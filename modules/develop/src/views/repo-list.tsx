import { memo, startTransition, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  Checkbox,
  EmptyState,
  Field,
  Input,
  Modal,
  PageHeader,
  Select,
  Textarea,
  useMediaQuery,
  useToast,
  segmentedTrackClass,
  RefreshButton,
} from '@adhar/shell-ui';
import { cn, formatRelative } from '@adhar/utils';
import { gitea } from '@adhar/api-clients';
import { groupByOwner, repoOwner } from '../data/repo-grouping.ts';
import {
  useCreateRepo,
  useDeleteRepo,
  useOpenPrCounts,
  usePrefetchRepo,
  useRepoAddress,
  useRepos,
  useUpdateRepo,
} from '../data/git.ts';
import { RepoMark } from '../components/repo-picker.tsx';
import { useDevelopParams, useSetDevelopParams } from '../data/nav.ts';
import { Chip, ChipGroup, FilterSection, GiteaError, IconFilter, IconRows, IconSort, LayoutBtn, MenuItem, Popover, Segmented, StatTile, ToolbarBtn } from '../components/list-kit.tsx';
import { RepoDrawer } from '../components/repo-drawer.tsx';
import { CloudEnvLaunch } from '../components/cloud-env-launch.tsx';
import { copy, fmtKb, IconGrid, IconList, IconMore, IconPlus, IconSearch, langColor, RepoBadges } from '../components/repo-bits.tsx';

/**
 * Repository management — the full Gitea surface for the active org.
 *
 * The page is a browser first: a stats strip that doubles as one-click
 * filters, a search box, a Filters popover (visibility, state, language,
 * topic, activity), a sort menu with direction, three layouts (grid, table,
 * compact list) and sortable column headers in the table. Every active
 * filter shows as a removable chip, so the state of the list is never a
 * mystery. Layout and sort are remembered per browser.
 *
 * Actions on a repository live in one ⋯ menu shared by every layout, so the
 * table no longer needs a row of four buttons that overflowed the viewport.
 */

type Visibility = 'all' | 'public' | 'private';
type State = 'all' | 'active' | 'archived' | 'template' | 'fork' | 'mirror' | 'empty';
type Activity = 'any' | 'issues' | 'prs' | 'recent' | 'stale';
type SortKey = 'updated' | 'name' | 'stars' | 'issues' | 'prs' | 'created' | 'size';
type Dir = 'asc' | 'desc';
type Layout = 'grid' | 'table' | 'compact';

interface Prefs {
  layout: Layout;
  sort: SortKey;
  dir: Dir;
}
const PREFS_KEY = 'adhar.develop.repos.prefs.v3';
const DEFAULT_PREFS: Prefs = { layout: 'table', sort: 'updated', dir: 'desc' };
function loadPrefs(): Prefs {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(PREFS_KEY) : null;
    if (raw) return { ...DEFAULT_PREFS, ...(JSON.parse(raw) as Partial<Prefs>) };
  } catch { /* ignore */ }
  return DEFAULT_PREFS;
}

const SORTS: Array<{ key: SortKey; label: string; defaultDir: Dir }> = [
  { key: 'updated', label: 'Recently updated', defaultDir: 'desc' },
  { key: 'created', label: 'Newest', defaultDir: 'desc' },
  { key: 'name', label: 'Name', defaultDir: 'asc' },
  { key: 'stars', label: 'Stars', defaultDir: 'desc' },
  { key: 'issues', label: 'Open issues', defaultDir: 'desc' },
  { key: 'prs', label: 'Open PRs', defaultDir: 'desc' },
  { key: 'size', label: 'Size', defaultDir: 'desc' },
];

const STATE_LABEL: Record<State, string> = {
  all: 'All states', active: 'Active', archived: 'Archived', template: 'Templates', fork: 'Forks', mirror: 'Mirrors', empty: 'Empty',
};
const ACTIVITY_LABEL: Record<Activity, string> = {
  any: 'Any activity', issues: 'Has open issues', prs: 'Has open PRs', recent: 'Updated this week', stale: 'Quiet for 90+ days',
};

const WEEK_MS = 7 * 86_400_000;

/**
 * Paint the first screenful of rows now and the rest right after, as a
 * low-priority render — mounting 150 rows in one go held the first paint of
 * the page (and of Back to it) for ~90 ms.
 */
function useProgressive(total: number, first = 30): number {
  const [n, setN] = useState(first);
  useEffect(() => {
    if (n >= total) return;
    const id = requestAnimationFrame(() => startTransition(() => setN(Number.POSITIVE_INFINITY)));
    return () => cancelAnimationFrame(id);
  }, [n, total]);
  return Math.min(n, total);
}
const STALE_MS = 90 * 86_400_000;

export function RepoList() {
  const q = useRepos();
  // Open PR counts come off the repo list itself (`open_pr_counter`): no
  // per-repository requests competing with the clicks on this page.
  const { counts: prCount, isLoading: prCountLoading } = useOpenPrCounts();
  const prefetchRepo = usePrefetchRepo();
  const toast = useToast();
  const update = useUpdateRepo();
  const del = useDeleteRepo();
  const [search, setSearch] = useState('');
  const [visibility, setVisibility] = useState<Visibility>('all');
  const [state, setState] = useState<State>('active');
  const [language, setLanguage] = useState<string>('all');
  const [topic, setTopic] = useState<string>('all');
  const [activity, setActivity] = useState<Activity>('any');
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs);
  const params = useDevelopParams();
  const setParams = useSetDevelopParams();
  // The open repository (and its drawer tab) live in the URL, so the dashboard
  // and the other Develop pages can link straight to a repository's details.
  const openName = useRepoAddress(params.repo) ?? null;
  const setOpenName = useCallback((name: string | null) => setParams({ repo: name ?? undefined, tab: undefined }), [setParams]);
  // Typing stays at keyboard speed: the input updates now, the filtered and
  // sorted list follows as a low-priority render.
  const deferredSearch = useDeferredValue(search);
  const [refreshing, setRefreshing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<gitea.Repo | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch { /* ignore */ }
  }, [prefs]);

  // `/` focuses search, like the catalog. Skipped while typing elsewhere.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      const tag = t?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || t?.isContentEditable) return;
      e.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
    };
    globalThis.addEventListener('keydown', onKey);
    return () => globalThis.removeEventListener('keydown', onKey);
  }, []);

  const all = useMemo(() => q.data ?? [], [q.data]);

  const languages = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of all) if (r.language) m.set(r.language, (m.get(r.language) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [all]);
  const topics = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of all) for (const t of r.topics ?? []) m.set(t, (m.get(t) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 24);
  }, [all]);

  const now = Date.now();
  const list = useMemo(() => {
    const f = deferredSearch.trim().toLowerCase();
    let out = all.filter((r) => {
      if (visibility === 'public' && r.private) return false;
      if (visibility === 'private' && !r.private) return false;
      if (state === 'active' && r.archived) return false;
      if (state === 'archived' && !r.archived) return false;
      if (state === 'template' && !r.template) return false;
      if (state === 'fork' && !r.fork) return false;
      if (state === 'mirror' && !r.mirror) return false;
      if (state === 'empty' && !r.empty) return false;
      if (language !== 'all' && r.language !== language) return false;
      if (topic !== 'all' && !(r.topics ?? []).includes(topic)) return false;
      if (activity === 'issues' && r.open_issues_count === 0) return false;
      if (activity === 'prs' && !(prCount.get(r.name) ?? 0)) return false;
      if (activity === 'recent' && now - Date.parse(r.updated_at) > WEEK_MS) return false;
      if (activity === 'stale' && now - Date.parse(r.updated_at) < STALE_MS) return false;
      return true;
    });
    if (f) {
      out = out.filter((r) =>
        // `full_name`, so typing "adhar/pack" finds it the way it is written.
        r.full_name.toLowerCase().includes(f) ||
        r.name.toLowerCase().includes(f) ||
        (r.description ?? '').toLowerCase().includes(f) ||
        (r.language ?? '').toLowerCase().includes(f) ||
        (r.topics ?? []).some((t) => t.toLowerCase().includes(f))
      );
    }
    const sign = prefs.dir === 'asc' ? 1 : -1;
    const cmp = (a: gitea.Repo, b: gitea.Repo): number => {
      switch (prefs.sort) {
        case 'name':
          return a.name.localeCompare(b.name);
        case 'stars':
          return a.stars_count - b.stars_count;
        case 'issues':
          return a.open_issues_count - b.open_issues_count;
        case 'prs':
          return (prCount.get(a.name) ?? 0) - (prCount.get(b.name) ?? 0);
        case 'created':
          return (a.created_at ?? '').localeCompare(b.created_at ?? '');
        case 'size':
          return (a.size ?? 0) - (b.size ?? 0);
        default:
          return a.updated_at.localeCompare(b.updated_at);
      }
    };
    out.sort((a, b) => sign * cmp(a, b) || a.name.localeCompare(b.name));
    return out;
  }, [all, deferredSearch, visibility, state, language, topic, activity, prefs.sort, prefs.dir, prCount, now]);

  const open = all.find((r) => r.name === openName) ?? null;
  const shownCount = useProgressive(list.length);
  // A nine-column table cannot fit a phone; there the table layout reads as
  // the compact list (the preference itself is kept for wider screens).
  const wide = useMediaQuery('(min-width: 640px)');
  const layout: Layout = !wide && prefs.layout === 'table' ? 'compact' : prefs.layout;
  const shown = useMemo(() => list.slice(0, shownCount), [list, shownCount]);

  const stats = useMemo(() => {
    const active = all.filter((r) => !r.archived);
    return {
      total: all.length,
      active: active.length,
      priv: all.filter((r) => r.private).length,
      pub: all.filter((r) => !r.private).length,
      archived: all.filter((r) => r.archived).length,
      templates: all.filter((r) => r.template).length,
      forks: all.filter((r) => r.fork).length,
      issues: active.reduce((s, r) => s + r.open_issues_count, 0),
      prs: [...prCount.values()].reduce((s, n) => s + n, 0),
      stars: all.reduce((s, r) => s + r.stars_count, 0),
      size: all.reduce((s, r) => s + (r.size ?? 0), 0),
      recent: all.filter((r) => now - Date.parse(r.updated_at) <= WEEK_MS).length,
    };
  }, [all, prCount, now]);

  const act = useCallback(async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
      toast.success(label);
    } catch (e) {
      toast.error(label, { description: e instanceof Error ? e.message : String(e) });
    }
  }, [toast]);

  const setSort = (key: SortKey, dir?: Dir) =>
    setPrefs((p) => ({
      ...p,
      sort: key,
      dir: dir ?? (p.sort === key ? (p.dir === 'asc' ? 'desc' : 'asc') : SORTS.find((s) => s.key === key)!.defaultDir),
    }));

  const activeChips: Array<{ key: string; label: string; clear(): void }> = [
    visibility !== 'all' ? { key: 'vis', label: visibility === 'private' ? 'Private' : 'Public', clear: () => setVisibility('all') } : null,
    state !== 'active' ? { key: 'state', label: STATE_LABEL[state], clear: () => setState('active') } : null,
    language !== 'all' ? { key: 'lang', label: language, clear: () => setLanguage('all') } : null,
    topic !== 'all' ? { key: 'topic', label: `#${topic}`, clear: () => setTopic('all') } : null,
    activity !== 'any' ? { key: 'act', label: ACTIVITY_LABEL[activity], clear: () => setActivity('any') } : null,
  ].filter(Boolean) as Array<{ key: string; label: string; clear(): void }>;
  const clearAll = () => {
    setSearch('');
    setVisibility('all');
    setState('active');
    setLanguage('all');
    setTopic('all');
    setActivity('any');
  };

  // Stable row actions, so opening a drawer (a URL change that re-renders
  // this page) does not re-render all the memoised rows.
  const { mutateAsync: updateRepo } = update;
  const actions = useMemo<RowActions>(() => ({
    open: (r) => setOpenName(r.name),
    archive: (r) => act(r.archived ? `Unarchived ${r.name}` : `Archived ${r.name}`, () => updateRepo({ repo: r.name, body: { archived: !r.archived } })),
    remove: (r) => setConfirmDelete(r),
    prefetch: prefetchRepo,
  }), [setOpenName, act, updateRepo, prefetchRepo]);

  const refresh = () => {
    setRefreshing(true);
    void q.refetch().finally(() => setRefreshing(false));
  };

  // Header actions live in the page header (title left, actions right), the
  // same as Pull Requests / Issues — not inside the filter toolbar.
  const newRepoButton = (
    <Button size='sm' variant='primary' onClick={() => setCreating(true)}>
      <IconPlus /> New repository
    </Button>
  );
  if (q.isLoading) return <><PageHeader title='Repositories' /><RepoListSkeleton layout={prefs.layout} /></>;
  if (q.isError && !q.data) {
    return <><PageHeader title='Repositories' /><GiteaError what='repositories' error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} /></>;
  }

  const sortDef = SORTS.find((s) => s.key === prefs.sort) ?? SORTS[0];

  return (
    <div className='space-y-4'>
      <PageHeader
        title='Repositories'
        actions={
          <>
            <RefreshButton onClick={refresh} busy={refreshing} />
            {/* One primary per view: an empty org's CTA is the empty state's. */}
            {all.length ? newRepoButton : null}
          </>
        }
      />
      {/* ── stats strip: each tile is a one-click filter ── */}
      <div className='grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-8'>
        <StatTile label='Repositories' value={stats.total} hint={`${stats.active} active`} on={state === 'all' && visibility === 'all' && activity === 'any'} onClick={() => { setState('all'); setVisibility('all'); setActivity('any'); }} />
        <StatTile label='Private' value={stats.priv} tone='slate' on={visibility === 'private'} onClick={() => setVisibility(visibility === 'private' ? 'all' : 'private')} />
        <StatTile label='Public' value={stats.pub} tone='info' on={visibility === 'public'} onClick={() => setVisibility(visibility === 'public' ? 'all' : 'public')} />
        <StatTile label='Open issues' value={stats.issues} tone={stats.issues > 0 ? 'amber' : 'emerald'} on={activity === 'issues'} hint={activity === 'issues' ? 'showing those' : 'click to show'} onClick={() => setActivity(activity === 'issues' ? 'any' : 'issues')} />
        <StatTile label='Open PRs' value={prCountLoading ? '…' : stats.prs} tone={stats.prs > 0 ? 'brand' : 'slate'} on={activity === 'prs'} hint={activity === 'prs' ? 'showing those' : 'across the org'} onClick={() => setActivity(activity === 'prs' ? 'any' : 'prs')} />
        <StatTile label='Active this week' value={stats.recent} tone='emerald' on={activity === 'recent'} hint='updated in 7 days' onClick={() => setActivity(activity === 'recent' ? 'any' : 'recent')} />
        <StatTile label='Templates' value={stats.templates} tone='violet' on={state === 'template'} hint={`${stats.archived} archived`} onClick={() => setState(state === 'template' ? 'active' : 'template')} />
        <StatTile label='Storage' value={fmtKb(stats.size)} hint={`${stats.stars} stars · ${stats.forks} forks`} />
      </div>

      {/* ── toolbar ── */}
      <div className='rounded-xl border border-edge-default bg-surface-raised p-2 shadow-sm'>
        <div className='flex flex-wrap items-center gap-2'>
          <div className='relative min-w-0 flex-1 basis-64'>
            <span className='pointer-events-none absolute inset-y-0 left-2.5 flex items-center text-content-subtle'>
              <IconSearch />
            </span>
            <input
              ref={searchRef}
              type='search'
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder='Search repositories, descriptions, topics, languages…'
              aria-label='Search repositories'
              className='block h-9 w-full rounded-lg border border-edge-default bg-surface-app pl-8 pr-14 text-[13px] text-content placeholder:text-content-subtle focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-400/20'
            />
            <span className='pointer-events-none absolute inset-y-0 right-2.5 hidden items-center gap-1 sm:flex'>
              {search ? null : <kbd className='rounded border border-edge-default bg-surface-sunken px-1.5 py-0.5 font-mono text-[10px] text-content-subtle'>/</kbd>}
            </span>
            {search ? (
              <button type='button' onClick={() => setSearch('')} aria-label='Clear search' className='absolute inset-y-0 right-2 flex items-center text-[11px] font-medium text-content-subtle hover:text-content'>clear</button>
            ) : null}
          </div>

          <FiltersMenu
            count={activeChips.length}
            visibility={visibility} onVisibility={setVisibility}
            state={state} onState={setState}
            language={language} languages={languages} onLanguage={setLanguage}
            topic={topic} topics={topics} onTopic={setTopic}
            activity={activity} onActivity={setActivity}
            onClear={clearAll}
          />

          <SortMenu sort={prefs.sort} dir={prefs.dir} onSort={setSort} onDir={(d) => setPrefs((p) => ({ ...p, dir: d }))} label={sortDef.label} />

          <div className={segmentedTrackClass} role='radiogroup' aria-label='Layout'>
            <LayoutBtn on={prefs.layout === 'grid'} onClick={() => setPrefs((p) => ({ ...p, layout: 'grid' }))} title='Grid'><IconGrid /></LayoutBtn>
            <LayoutBtn on={prefs.layout === 'table'} onClick={() => setPrefs((p) => ({ ...p, layout: 'table' }))} title='Table'><IconList /></LayoutBtn>
            <LayoutBtn on={prefs.layout === 'compact'} onClick={() => setPrefs((p) => ({ ...p, layout: 'compact' }))} title='Compact list'><IconRows /></LayoutBtn>
          </div>

        </div>

        {/* Active filters as chips, plus the count — the state of the list, in words. */}
        <div className='mt-2 flex flex-wrap items-center gap-1.5 px-0.5 text-[11px] text-content-subtle'>
          <span className='tabular-nums'>
            {list.length === all.length ? `${all.length} ${all.length === 1 ? 'repository' : 'repositories'}` : `${list.length} of ${all.length}`}
          </span>
          {search ? <Chip onClear={() => setSearch('')}>“{search}”</Chip> : null}
          {activeChips.map((c) => <Chip key={c.key} onClear={c.clear}>{c.label}</Chip>)}
          {activeChips.length || search ? (
            <button type='button' onClick={clearAll} className='ml-1 font-medium text-content-muted underline-offset-2 hover:text-content hover:underline'>Clear all</button>
          ) : (
            <span>· sorted by {sortDef.label.toLowerCase()} {prefs.dir === 'asc' ? '↑' : '↓'}</span>
          )}
        </div>
      </div>

      {/* ── list ── */}
      {list.length === 0
        ? (
          <EmptyState
            title={all.length === 0 ? 'No repositories yet' : 'No matches'}
            description={all.length === 0
              ? 'Create the first repository in this org, or push one with git.'
              : 'Try a different search or clear the filters.'}
            action={all.length === 0
              ? newRepoButton
              : <Button size='sm' variant='secondary' onClick={clearAll}>Clear filters</Button>}
          />
        )
        : layout === 'grid'
        ? (
          <div className='flex flex-col gap-4'>
            {groupByOwner(shown).map((g) => (
              <section key={g.owner || '_'}>
                {g.owner ? <OwnerHeading owner={g.owner} count={g.repos.length} /> : null}
                <div className='grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3'>
                  {g.repos.map((r) => (
                    <RepoCard key={r.id} repo={r} prs={prCount.get(r.name) ?? 0} selected={r.name === openName} actions={actions} />
                  ))}
                </div>
              </section>
            ))}
          </div>
        )
        : layout === 'compact'
        ? (
          <div className='flex flex-col gap-4'>
            {groupByOwner(shown).map((g) => (
              <section key={g.owner || '_'}>
                {g.owner ? <OwnerHeading owner={g.owner} count={g.repos.length} /> : null}
                <div className='divide-y divide-edge-subtle rounded-xl border border-edge-default bg-surface-raised'>
                  {g.repos.map((r) => (
                    <RepoRow key={r.id} repo={r} prs={prCount.get(r.name) ?? 0} selected={r.name === openName} actions={actions} />
                  ))}
                </div>
              </section>
            ))}
          </div>
        )
        : (
          <RepoTable rows={shown} prCount={prCount} sort={prefs.sort} dir={prefs.dir} onSort={setSort} actions={actions} openName={openName} />
        )}

      {open ? <RepoDrawer key={open.name} repo={open} tab={params.tab} onTab={(t) => setParams({ tab: t === 'overview' ? undefined : t })} onClose={() => setOpenName(null)} onDeleted={() => setOpenName(null)} /> : null}

      <CreateRepoModal open={creating} onClose={() => setCreating(false)} onCreated={(r) => { setCreating(false); setOpenName(r.name); }} />

      <Modal
        open={!!confirmDelete}
        onClose={() => setConfirmDelete(null)}
        title={`Delete ${confirmDelete?.name ?? ''}?`}
        description='This permanently removes the repository, its issues, pull requests, releases and wiki from Gitea. This cannot be undone.'
        width='sm'
        footer={
          <div className='flex justify-end gap-2'>
            <Button variant='secondary' size='sm' onClick={() => setConfirmDelete(null)}>Cancel</Button>
            <Button
              variant='danger'
              size='sm'
              loading={del.isPending}
              onClick={() => {
                const r = confirmDelete!;
                act(`Deleted ${r.name}`, () => del.mutateAsync(r.name)).then(() => {
                  setConfirmDelete(null);
                  if (openName === r.name) setOpenName(null);
                });
              }}
            >
              Delete repository
            </Button>
          </div>
        }
      >
        <DeleteHint repo={confirmDelete} />
      </Modal>
    </div>
  );
}

function DeleteHint({ repo }: { repo: gitea.Repo | null }) {
  if (!repo) return null;
  return (
    <ul className='space-y-1 text-xs text-content-muted'>
      <li>{repo.open_issues_count} open issue{repo.open_issues_count === 1 ? '' : 's'} will be lost.</li>
      <li>{repo.forks_count} fork{repo.forks_count === 1 ? '' : 's'} will be detached.</li>
      {repo.archived ? null : <li>Consider archiving instead — it keeps history read-only.</li>}
    </ul>
  );
}

/* ─────────── toolbar menus ─────────── */

function FiltersMenu(p: {
  count: number;
  visibility: Visibility; onVisibility(v: Visibility): void;
  state: State; onState(s: State): void;
  language: string; languages: Array<[string, number]>; onLanguage(l: string): void;
  topic: string; topics: Array<[string, number]>; onTopic(t: string): void;
  activity: Activity; onActivity(a: Activity): void;
  onClear(): void;
}) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  return (
    <div className='relative'>
      <ToolbarBtn on={open} onClick={() => setOpen((o) => !o)} badge={p.count} title='Filters'>
        <IconFilter /> Filters
      </ToolbarBtn>
      {/* The popover is wrapped so the trigger counts as "inside": a click on
          it toggles instead of closing and reopening. */}
      <Popover open={open} onClose={close} width='w-[22rem] max-w-[calc(100vw-2rem)]'>
        <FilterSection title='Visibility'>
          <Segmented value={p.visibility} onChange={p.onVisibility} options={[['all', 'Any'], ['public', 'Public'], ['private', 'Private']]} />
        </FilterSection>
        <FilterSection title='State'>
          <ChipGroup value={p.state} onChange={p.onState} options={(Object.keys(STATE_LABEL) as State[]).map((k) => [k, STATE_LABEL[k]])} />
        </FilterSection>
        <FilterSection title='Activity'>
          <ChipGroup value={p.activity} onChange={p.onActivity} options={(Object.keys(ACTIVITY_LABEL) as Activity[]).map((k) => [k, ACTIVITY_LABEL[k]])} />
        </FilterSection>
        {p.languages.length ? (
          <FilterSection title='Language'>
            <ChipGroup value={p.language} onChange={p.onLanguage} options={[['all', 'Any'], ...p.languages.map(([l, n]) => [l, `${l} · ${n}`] as [string, string])]} swatch={(v) => (v === 'all' ? undefined : langColor(v))} />
          </FilterSection>
        ) : null}
        {p.topics.length ? (
          <FilterSection title='Topic'>
            <ChipGroup value={p.topic} onChange={p.onTopic} options={[['all', 'Any'], ...p.topics.map(([t, n]) => [t, `${t} · ${n}`] as [string, string])]} />
          </FilterSection>
        ) : null}
        <div className='mt-1 flex items-center justify-between border-t border-edge-subtle px-1 pt-2'>
          <button type='button' onClick={p.onClear} className='text-[11px] font-medium text-content-muted hover:text-content'>Reset</button>
          <button type='button' onClick={close} className='rounded-md bg-surface-sunken px-2.5 py-1 text-[11px] font-medium text-content hover:bg-edge-subtle'>Done</button>
        </div>
      </Popover>
    </div>
  );
}

function SortMenu({ sort, dir, onSort, onDir, label }: { sort: SortKey; dir: Dir; onSort(k: SortKey, d?: Dir): void; onDir(d: Dir): void; label: string }) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  return (
    <div className='relative'>
      <ToolbarBtn on={open} onClick={() => setOpen((o) => !o)} title='Sort'>
        <IconSort /> <span className='hidden sm:inline'>{label}</span><span className='sm:hidden'>Sort</span>
        <span className='text-content-subtle'>{dir === 'asc' ? '↑' : '↓'}</span>
      </ToolbarBtn>
      <Popover open={open} onClose={close} width='w-56'>
        <div className='px-2 pb-1 pt-0.5 text-[10px] font-semibold uppercase tracking-wider text-content-subtle'>Sort by</div>
        {SORTS.map((s) => (
          <button
            key={s.key}
            type='button'
            onClick={() => { onSort(s.key, s.key === sort ? undefined : s.defaultDir); }}
            className={cn('flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-[12px] transition-colors', s.key === sort ? 'bg-surface-sunken font-medium text-content' : 'text-content-muted hover:bg-surface-sunken hover:text-content')}
          >
            {s.label}
            {s.key === sort ? <span className='text-content-subtle'>{dir === 'asc' ? '↑' : '↓'}</span> : null}
          </button>
        ))}
        <div className='mt-1 border-t border-edge-subtle px-1 pt-1.5'>
          <Segmented value={dir} onChange={onDir} options={[['desc', 'Descending'], ['asc', 'Ascending']]} />
        </div>
      </Popover>
    </div>
  );
}

/* ─────────── the ⋯ menu every layout shares ─────────── */

interface RepoActions {
  onOpen(): void;
  onArchive(): void;
  onDelete(): void;
}

/** Row actions shared by every layout — one stable object for the whole list. */
interface RowActions {
  open(r: gitea.Repo): void;
  archive(r: gitea.Repo): void;
  remove(r: gitea.Repo): void;
  prefetch(r: gitea.Repo): void;
}

/**
 * Hover / focus intent: warm the drawer's data once the pointer has rested on
 * a row for a beat, so the click that usually follows is a cache hit. A
 * pointer sweeping across the list fires nothing.
 */
function useIntent(r: gitea.Repo, prefetch: (r: gitea.Repo) => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);
  return useMemo(() => ({
    onPointerEnter: () => {
      cancel();
      timer.current = setTimeout(() => prefetch(r), 120);
    },
    onPointerLeave: cancel,
    onFocus: () => prefetch(r),
  }), [r, prefetch, cancel]);
}

function RepoMenu({ repo: r, onOpen, onArchive, onDelete, align = 'right' }: { repo: gitea.Repo; align?: 'left' | 'right' } & RepoActions) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const toast = useToast();
  return (
    <div className='relative shrink-0' onClick={(e) => e.stopPropagation()}>
      <button
        type='button'
        aria-label={`Actions for ${r.name}`}
        aria-haspopup='menu'
        aria-expanded={open}
        onClick={() => setOpen((m) => !m)}
        className={cn('flex h-7 w-7 items-center justify-center rounded-md text-content-subtle transition-colors hover:bg-surface-sunken hover:text-content', open && 'bg-surface-sunken text-content')}
      >
        <IconMore />
      </button>
      <Popover open={open} onClose={close} align={align} width='w-52'>
        <div role='menu' className='p-0'>
          <MenuItem onClick={() => { close(); onOpen(); }}>Open details</MenuItem>
          <MenuItem onClick={() => { close(); copy(r.clone_url ?? `${r.html_url}.git`, toast); }}>Copy HTTPS clone URL</MenuItem>
          {r.ssh_url ? <MenuItem onClick={() => { close(); copy(r.ssh_url!, toast); }}>Copy SSH clone URL</MenuItem> : null}
          <MenuItem onClick={() => { close(); globalThis.open(r.html_url, '_blank', 'noopener'); }}>Open in Gitea ↗</MenuItem>
          <div className='my-1 border-t border-edge-subtle' />
          <MenuItem onClick={() => { close(); onArchive(); }}>{r.archived ? 'Unarchive' : 'Archive'}</MenuItem>
          <MenuItem danger onClick={() => { close(); onDelete(); }}>Delete…</MenuItem>
        </div>
      </Popover>
    </div>
  );
}

/* ─────────── grid cards ─────────── */

/**
 * A repository's name, qualified by its owner.
 *
 * Bare names are ambiguous the moment an install has more than a handful of
 * repos, and they lose the one piece of grouping information the name already
 * carries: `packages` could belong to anyone, `adhar/packages` could not. The
 * owner is rendered a step back from the name so the qualifier reads as
 * context rather than as half the title — the same way a path reads.
 */
function RepoName({ repo: r, className }: { repo: gitea.Repo; className?: string }) {
  const owner = repoOwner(r);
  return (
    <span className={cn('truncate', className)} title={r.full_name}>
      {owner
        ? <span className='font-normal text-content-subtle'>{owner}/</span>
        : null}
      {/* A project-organisation repository's `name` is its address (`shop/cart`): the owner is already written. */}
      {gitea.repoShortName(r.name)}
    </span>
  );
}

/** The heading over one owner's repositories. */
function OwnerHeading({ owner, count }: { owner: string; count: number }) {
  return (
    <div className='mb-2 mt-1 flex items-center gap-2 first:mt-0'>
      <span className='text-[12px] font-semibold text-content'>{owner}</span>
      <span className='rounded-full bg-surface-sunken px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-content-muted'>
        {count}
      </span>
      <span aria-hidden className='h-px flex-1 bg-edge-subtle' />
    </div>
  );
}

const RepoCard = memo(function RepoCard({ repo: r, prs, selected, actions }: { repo: gitea.Repo; prs: number; selected: boolean; actions: RowActions }) {
  const topics = (r.topics ?? []).slice(0, 4);
  const intent = useIntent(r, actions.prefetch);
  const onOpen = () => actions.open(r);
  const onArchive = () => actions.archive(r);
  const onDelete = () => actions.remove(r);
  return (
    <div
      role='button'
      tabIndex={0}
      aria-current={selected || undefined}
      onClick={onOpen}
      onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onOpen(); } }}
      {...intent}
      className={cn(
        'group relative flex h-full min-h-56 flex-col overflow-hidden rounded-xl border bg-surface-raised text-left shadow-sm transition-colors duration-150 hover:border-edge-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500',
        selected ? 'border-edge-strong ring-2 ring-brand-500/25' : r.archived ? 'border-edge-subtle opacity-80' : 'border-edge-default',
      )}
    >
      <span aria-hidden className='absolute inset-y-0 left-0 w-1' style={{ background: langColor(r.language) }} />
      <div className='flex flex-1 flex-col p-4 pl-5'>
        <div className='flex items-start gap-3'>
          <RepoMark name={r.name} />
          <div className='min-w-0 flex-1'>
            <div className='flex flex-wrap items-center gap-1.5'>
              <RepoName repo={r} className='text-[14px] font-semibold text-content' />
              <RepoBadges repo={r} compact />
            </div>
            <div className='mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-content-subtle'>
              <span className='rounded bg-surface-sunken px-1.5 py-0.5 font-mono'>{r.default_branch}</span>
              {r.language ? <span className='inline-flex items-center gap-1'><i className='h-2 w-2 rounded-full' style={{ background: langColor(r.language) }} />{r.language}</span> : null}
              {r.fork && r.parent ? <span>forked from {r.parent.full_name}</span> : null}
            </div>
          </div>
          <RepoMenu repo={r} onOpen={onOpen} onArchive={onArchive} onDelete={onDelete} />
        </div>

        {/* Three lines are always reserved so the stats sit at the same height on every card. */}
        <p className={cn('mt-2.5 line-clamp-2 min-h-[2lh] text-xs leading-relaxed', r.description ? 'text-content-muted' : 'italic text-content-subtle')}>
          {r.description || 'No description'}
        </p>
        <div className='mt-2 flex min-h-5 flex-wrap gap-1'>
          {topics.map((t) => <span key={t} className='rounded-full bg-surface-sunken px-2 py-0.5 text-[10px] font-medium text-content-muted'>#{t}</span>)}
          {(r.topics?.length ?? 0) > 4 ? <span className='text-[10px] text-content-subtle'>+{r.topics!.length - 4}</span> : null}
        </div>

        <div className='mt-3 grid grid-cols-4 gap-1.5 text-center'>
          <Stat label='Issues' value={r.open_issues_count} accent={r.open_issues_count > 0 ? 'amber' : 'slate'} />
          <Stat label='PRs' value={prs} accent={prs > 0 ? 'brand' : 'slate'} />
          <Stat label='Stars' value={r.stars_count} />
          <Stat label='Forks' value={r.forks_count} />
        </div>
      </div>
      <div className='mt-auto flex items-center justify-between gap-3 border-t border-edge-subtle bg-surface-sunken/40 px-4 py-2 pl-5 text-[11px] text-content-muted'>
        <span className='min-w-0 truncate' title={r.updated_at}>Updated {formatRelative(r.updated_at)}{r.size !== undefined ? ` · ${fmtKb(r.size)}` : ''}</span>
        {r.empty || r.archived ? null : <CloudEnvLaunch repo={gitea.repoShortName(r.name)} cloneUrl={r.clone_url ?? `${r.html_url}.git`} compact />}
      </div>
    </div>
  );
});

/* ─────────── compact rows ─────────── */

const RepoRow = memo(function RepoRow({ repo: r, prs, selected, actions }: { repo: gitea.Repo; prs: number; selected: boolean; actions: RowActions }) {
  const intent = useIntent(r, actions.prefetch);
  const onOpen = () => actions.open(r);
  const onArchive = () => actions.archive(r);
  const onDelete = () => actions.remove(r);
  return (
    <div
      role='button'
      tabIndex={0}
      aria-current={selected || undefined}
      onClick={onOpen}
      onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onOpen(); } }}
      {...intent}
      className={cn('group flex items-center gap-3 px-3 py-2 transition-colors first:rounded-t-xl last:rounded-b-xl hover:bg-surface-sunken/50 active:bg-surface-sunken', selected && 'bg-brand-500/10', r.archived && 'opacity-70')}
    >
      <RepoMark name={r.name} />
      <div className='min-w-0 flex-1'>
        <div className='flex flex-wrap items-center gap-1.5'>
          <RepoName repo={r} className='text-[13px] font-semibold text-content' />
          <RepoBadges repo={r} compact />
          {r.language ? <span className='inline-flex items-center gap-1 text-[11px] text-content-subtle'><i className='h-2 w-2 rounded-full' style={{ background: langColor(r.language) }} />{r.language}</span> : null}
        </div>
        {r.description ? <div className='truncate text-[11px] text-content-muted'>{r.description}</div> : null}
      </div>
      <div className='hidden shrink-0 items-center gap-3 text-[11px] tabular-nums text-content-muted md:flex'>
        <span title='Open issues' className={r.open_issues_count > 0 ? 'text-amber-700 dark:text-amber-300' : ''}>{r.open_issues_count} issues</span>
        <span title='Open pull requests' className={prs > 0 ? 'text-brand-700 dark:text-brand-300' : ''}>{prs} PRs</span>
        <span title='Stars'>★ {r.stars_count}</span>
        <span className='w-20 text-right text-content-subtle' title={r.updated_at}>{formatRelative(r.updated_at)}</span>
      </div>
      {r.empty || r.archived ? null : <CloudEnvLaunch repo={gitea.repoShortName(r.name)} cloneUrl={r.clone_url ?? `${r.html_url}.git`} compact />}
      <RepoMenu repo={r} onOpen={onOpen} onArchive={onArchive} onDelete={onDelete} />
    </div>
  );
});

/* ─────────── table ─────────── */

const COLUMNS: Array<{ key: SortKey | 'language' | 'branch'; label: string; sortable: boolean; className?: string; align?: 'right' }> = [
  { key: 'name', label: 'Repository', sortable: true, className: 'min-w-0' },
  { key: 'language', label: 'Language', sortable: false, className: 'hidden md:table-cell w-32' },
  { key: 'branch', label: 'Branch', sortable: false, className: 'hidden xl:table-cell w-24' },
  { key: 'issues', label: 'Issues', sortable: true, className: 'w-16 sm:w-20', align: 'right' },
  { key: 'prs', label: 'PRs', sortable: true, className: 'hidden sm:table-cell w-16', align: 'right' },
  { key: 'stars', label: 'Stars', sortable: true, className: 'hidden lg:table-cell w-16', align: 'right' },
  { key: 'size', label: 'Size', sortable: true, className: 'hidden lg:table-cell w-20', align: 'right' },
  { key: 'updated', label: 'Updated', sortable: true, className: 'hidden sm:table-cell w-28' },
];

function RepoTable({ rows, prCount, sort, dir, onSort, actions, openName }: {
  rows: gitea.Repo[];
  prCount: Map<string, number>;
  sort: SortKey;
  dir: Dir;
  onSort(k: SortKey): void;
  actions: RowActions;
  openName: string | null;
}) {
  return (
    <div className='overflow-hidden rounded-xl border border-edge-default bg-surface-raised'>
      <table className='w-full table-fixed text-left text-xs'>
        <RepoTableHead sort={sort} dir={dir} onSort={onSort} />
        <tbody className='divide-y divide-edge-subtle'>
          {rows.map((r) => <RepoTableRow key={r.id} repo={r} prs={prCount.get(r.name) ?? 0} selected={r.name === openName} actions={actions} />)}
        </tbody>
      </table>
    </div>
  );
}

function RepoTableHead({ sort, dir, onSort }: { sort: SortKey; dir: Dir; onSort(k: SortKey): void }) {
  return (
    <thead className='bg-surface-sunken/60 text-[10px] font-semibold uppercase tracking-wider text-content-subtle'>
      <tr>
        {COLUMNS.map((c) => {
          const on = c.sortable && c.key === sort;
          return (
            <th key={c.key} scope='col' aria-sort={on ? (dir === 'asc' ? 'ascending' : 'descending') : undefined} className={cn('px-3 py-2', c.className, c.align === 'right' && 'text-right')}>
              {c.sortable ? (
                <button type='button' onClick={() => onSort(c.key as SortKey)} className={cn('inline-flex items-center gap-1 uppercase tracking-wider transition-colors hover:text-content', on && 'text-content')}>
                  {c.label}
                  <span className={cn('text-[9px]', on ? 'opacity-100' : 'opacity-0')}>{on && dir === 'asc' ? '↑' : '↓'}</span>
                </button>
              ) : c.label}
            </th>
          );
        })}
        <th scope='col' className='w-20 px-3 py-2 text-right'><span className='sr-only'>Actions</span></th>
      </tr>
    </thead>
  );
}

/** One table row — memoised: a drawer opening re-renders the page, not 150 rows. */
const RepoTableRow = memo(function RepoTableRow({ repo: r, prs, selected, actions }: { repo: gitea.Repo; prs: number; selected: boolean; actions: RowActions }) {
  const intent = useIntent(r, actions.prefetch);
  return (
    <tr
      aria-current={selected || undefined}
      className={cn(
        'group cursor-pointer transition-colors hover:bg-surface-sunken/40 active:bg-surface-sunken/70',
        selected && 'bg-brand-500/10 hover:bg-brand-500/10 dark:hover:bg-brand-500/15',
        r.archived && 'opacity-70',
      )}
      onClick={() => actions.open(r)}
      {...intent}
    >
      <td className='px-3 py-2'>
        <div className='flex items-center gap-2.5'>
          <RepoMark name={r.name} />
          <div className='min-w-0'>
            <div className='flex flex-wrap items-center gap-1.5'>
              {/* A real control inside the row, so keyboard users can open it. */}
              <button type='button' onClick={(e) => { e.stopPropagation(); actions.open(r); }} className='min-w-0 truncate text-left focus-visible:underline focus-visible:outline-none'>
                <RepoName repo={r} className='font-semibold text-content' />
              </button>
              <RepoBadges repo={r} compact />
            </div>
            {r.description ? <div className='truncate text-[11px] text-content-muted'>{r.description}</div> : null}
          </div>
        </div>
      </td>
      <td className='hidden px-3 py-2 text-content-muted md:table-cell'>
        {r.language ? <span className='flex items-center gap-1.5 truncate'><i className='h-2 w-2 shrink-0 rounded-full' style={{ background: langColor(r.language) }} />{r.language}</span> : <span className='text-content-subtle'>—</span>}
      </td>
      <td className='hidden truncate px-3 py-2 font-mono text-[11px] text-content-muted xl:table-cell'>{r.default_branch}</td>
      <td className={cn('px-3 py-2 text-right tabular-nums', r.open_issues_count > 0 ? 'font-medium text-amber-700 dark:text-amber-300' : 'text-content-subtle')}>{r.open_issues_count}</td>
      <td className={cn('hidden px-3 py-2 text-right tabular-nums sm:table-cell', prs > 0 ? 'font-medium text-brand-700 dark:text-brand-300' : 'text-content-subtle')}>{prs}</td>
      <td className='hidden px-3 py-2 text-right tabular-nums text-content-muted lg:table-cell'>{r.stars_count}</td>
      <td className='hidden px-3 py-2 text-right font-mono text-[11px] text-content-subtle lg:table-cell'>{r.size !== undefined ? fmtKb(r.size) : '—'}</td>
      <td className='hidden truncate px-3 py-2 text-content-muted sm:table-cell' title={r.updated_at}>{formatRelative(r.updated_at)}</td>
      <td className='px-2 py-2' onClick={(e) => e.stopPropagation()}>
        <div className='flex items-center justify-end gap-0.5'>
          {r.empty || r.archived ? null : <CloudEnvLaunch repo={gitea.repoShortName(r.name)} cloneUrl={r.clone_url ?? `${r.html_url}.git`} compact />}
          <RepoMenu repo={r} onOpen={() => actions.open(r)} onArchive={() => actions.archive(r)} onDelete={() => actions.remove(r)} />
        </div>
      </td>
    </tr>
  );
});

/**
 * First paint while Gitea lists the org: the page's real frame — stat strip,
 * toolbar and the rows of the chosen layout — in skeleton, so nothing jumps
 * when the list lands.
 */
function RepoListSkeleton({ layout }: { layout: Layout }) {
  return (
    <div role='status' aria-busy='true' aria-label='Loading repositories from Gitea' className='space-y-4'>
      <div className='grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-8'>
        {Array.from({ length: 8 }, (_, i) => (
          <div key={i} className='flex h-[58px] flex-col justify-center gap-1.5 rounded-xl border border-edge-default bg-surface-raised px-3'>
            <span className='skeleton-shimmer block h-2.5 w-16 rounded' style={{ animationDelay: `${i * 50}ms` }} />
            <span className='skeleton-shimmer block h-4 w-10 rounded' style={{ animationDelay: `${i * 50 + 25}ms` }} />
          </div>
        ))}
      </div>
      <div className='rounded-xl border border-edge-default bg-surface-raised p-2 shadow-sm'>
        <div className='flex flex-wrap items-center gap-2'>
          <span className='skeleton-shimmer block h-9 min-w-0 flex-1 basis-64 rounded-lg' />
          <span className='skeleton-shimmer block h-9 w-24 rounded-lg' />
          <span className='skeleton-shimmer hidden h-9 w-36 rounded-lg sm:block' />
          <span className='skeleton-shimmer ml-auto block h-8 w-36 rounded-md' />
        </div>
        <span className='skeleton-shimmer mt-2.5 block h-2.5 w-40 rounded' />
      </div>
      {layout === 'grid'
        ? (
          <div className='grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3'>
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className='min-h-56 space-y-3 rounded-xl border border-edge-default bg-surface-raised p-4'>
                <div className='flex items-center gap-3'>
                  <span className='skeleton-shimmer block h-9 w-9 rounded-lg' />
                  <div className='flex-1 space-y-1.5'>
                    <span className='skeleton-shimmer block h-3.5 w-2/3 rounded' />
                    <span className='skeleton-shimmer block h-2.5 w-1/3 rounded' />
                  </div>
                </div>
                <span className='skeleton-shimmer block h-2.5 w-full rounded' />
                <span className='skeleton-shimmer block h-2.5 w-4/5 rounded' />
                <div className='grid grid-cols-4 gap-1.5 pt-2'>
                  {Array.from({ length: 4 }, (_, k) => <span key={k} className='skeleton-shimmer block h-10 rounded-md' />)}
                </div>
              </div>
            ))}
          </div>
        )
        : (
          <div className='overflow-hidden rounded-xl border border-edge-default bg-surface-raised'>
            <div className='h-8 border-b border-edge-subtle bg-surface-sunken/60' />
            <ul className='divide-y divide-edge-subtle'>
              {Array.from({ length: 10 }, (_, i) => (
                <li key={i} className='flex items-center gap-3 px-3 py-2.5'>
                  <span className='skeleton-shimmer block h-8 w-8 shrink-0 rounded-lg' style={{ animationDelay: `${i * 45}ms` }} />
                  <div className='min-w-0 flex-1 space-y-1.5'>
                    <span className='skeleton-shimmer block h-3 rounded' style={{ width: `${38 + ((i * 17) % 30)}%`, animationDelay: `${i * 45}ms` }} />
                    <span className='skeleton-shimmer block h-2.5 rounded' style={{ width: `${50 + ((i * 11) % 25)}%`, animationDelay: `${i * 45 + 20}ms` }} />
                  </div>
                  <span className='skeleton-shimmer hidden h-3 w-16 rounded md:block' />
                  <span className='skeleton-shimmer block h-3 w-8 rounded' />
                  <span className='skeleton-shimmer block h-3 w-8 rounded' />
                  <span className='skeleton-shimmer hidden h-3 w-16 rounded sm:block' />
                </li>
              ))}
            </ul>
          </div>
        )}
      <span className='sr-only'>Loading repositories from Gitea…</span>
    </div>
  );
}

/* ─────────── create modal ─────────── */

const GITIGNORES = ['', 'Node', 'Go', 'Java', 'Python', 'Rust', 'Deno', 'Terraform', 'Helm', 'VisualStudioCode'];
const LICENSES = ['', 'Apache-2.0', 'MIT', 'BSD-3-Clause', 'GPL-3.0-only', 'MPL-2.0', 'Unlicense'];

function CreateRepoModal({ open, onClose, onCreated }: { open: boolean; onClose(): void; onCreated(r: gitea.Repo): void }) {
  const create = useCreateRepo();
  const toast = useToast();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [priv, setPriv] = useState(true);
  const [init, setInit] = useState(true);
  const [branch, setBranch] = useState('main');
  const [gitignore, setGitignore] = useState('');
  const [license, setLicense] = useState('');
  const [template, setTemplate] = useState(false);
  const valid = /^[a-zA-Z0-9_.-]{1,100}$/.test(name);

  useEffect(() => {
    if (!open) {
      setName('');
      setDescription('');
      setPriv(true);
      setInit(true);
      setBranch('main');
      setGitignore('');
      setLicense('');
      setTemplate(false);
    }
  }, [open]);

  const submit = async () => {
    if (!valid) return;
    try {
      const r = await create.mutateAsync({
        name,
        description: description || undefined,
        private: priv,
        auto_init: init,
        default_branch: branch || 'main',
        gitignores: init && gitignore ? gitignore : undefined,
        license: init && license ? license : undefined,
        readme: init ? 'Default' : undefined,
        template,
      });
      toast.success(`Created ${r.full_name}`);
      onCreated(r);
    } catch (e) {
      toast.error('Could not create repository', { description: e instanceof Error ? e.message : String(e) });
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title='New repository'
      description='Creates the repository in the active Gitea org. Initialising adds a README so it can be cloned immediately.'
      branded
      footer={
        <div className='flex justify-end gap-2'>
          <Button variant='secondary' size='sm' onClick={onClose}>Cancel</Button>
          <Button variant='primary' size='sm' disabled={!valid} loading={create.isPending} onClick={submit}>
            Create repository
          </Button>
        </div>
      }
    >
      <div className='space-y-3'>
        <Field label='Name' required error={name && !valid ? 'Letters, digits, . _ - only' : undefined}>
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder='my-service' autoFocus onKeyDown={(e) => e.key === 'Enter' && !create.isPending && submit()} />
        </Field>
        <Field label='Description'>
          <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder='What lives here?' />
        </Field>
        <div className='grid grid-cols-2 gap-3'>
          <Field label='Visibility'>
            <Select value={priv ? 'private' : 'public'} onChange={(e) => setPriv(e.target.value === 'private')} options={[{ value: 'private', label: 'Private' }, { value: 'public', label: 'Public' }]} />
          </Field>
          <Field label='Default branch'>
            <Input value={branch} onChange={(e) => setBranch(e.target.value)} />
          </Field>
        </div>
        <Checkbox label='Initialise with a README' description='Also lets you pick a .gitignore and licence.' checked={init} onChange={(e) => setInit(e.target.checked)} />
        {init
          ? (
            <div className='grid grid-cols-2 gap-3'>
              <Field label='.gitignore'>
                <Select value={gitignore} onChange={(e) => setGitignore(e.target.value)} options={GITIGNORES.map((g) => ({ value: g, label: g || 'None' }))} />
              </Field>
              <Field label='Licence'>
                <Select value={license} onChange={(e) => setLicense(e.target.value)} options={LICENSES.map((l) => ({ value: l, label: l || 'None' }))} />
              </Field>
            </div>
          )
          : null}
        <Checkbox label='Template repository' description='Others can generate new repos from it.' checked={template} onChange={(e) => setTemplate(e.target.checked)} />
      </div>
    </Modal>
  );
}

/* ─────────── bits ─────────── */

function Stat({ label, value, accent = 'slate' }: { label: string; value: number; accent?: 'slate' | 'brand' | 'amber' | 'emerald' }) {
  const tone = {
    slate: 'text-content',
    brand: 'text-brand-700 dark:text-brand-300',
    amber: 'text-amber-700 dark:text-amber-300',
    emerald: 'text-emerald-700 dark:text-emerald-300',
  }[accent];
  return (
    <div className='rounded-md border border-edge-subtle bg-surface-sunken/40 px-1 py-1.5'>
      <div className={`text-sm font-semibold tabular-nums ${tone}`}>{value}</div>
      <div className='text-[9px] font-semibold uppercase tracking-wider text-content-subtle'>{label}</div>
    </div>
  );
}

export default RepoList;
