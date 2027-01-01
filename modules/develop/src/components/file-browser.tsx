import { useMemo, useState } from 'react';
import { Button, EmptyState, Markdown, Select, useGiteaOrg } from '@adhar/shell-ui';
import { cn } from '@adhar/utils';
import { dirOf, resolveReadmeImage } from '../data/readme-assets.ts';
import { readmeHtmlToMarkdown } from '../data/readme-html.ts';
import { gitea } from '@adhar/api-clients';
import { useBranches, useFile, useTree } from '../data/git.ts';
import { CodeEditor } from './code-editor.tsx';
import { Segmented } from './list-kit.tsx';
import {
  displayTypeFor,
  isBinaryPath,
  isImagePath,
  languageForFilename,
  looksBinary,
  MAX_EDITOR_BYTES,
} from '../data/file-language.ts';

/**
 * Repository file browser + viewer.
 *
 * Left: a lazily-loaded, expandable file tree for the selected repo + branch
 * (backed by `useTree` — subtrees only fetch when a folder is opened).
 * Right: the selected file in Monaco, the editor VS Code is built on, so the
 * viewer has real grammar-aware highlighting, folding, bracket matching,
 * minimap and ⌘F search rather than being monospace text in a table.
 * README.md at the repo root is shown by default.
 *
 * It fills its parent, edge to edge: the tree and the file each scroll on
 * their own, so the parent must have a definite height. On a phone the tree
 * sits above the file.
 */
export function FileBrowser({ repo }: { repo: gitea.Repo }) {
  const branches = useBranches(repo.name);
  const [branch, setBranch] = useState(repo.default_branch);
  const [selected, setSelected] = useState<string | null>(null);

  const root = useTree(repo.name, branch, '');
  const rootReadme = root.data?.find((e) => e.path.toLowerCase() === 'readme.md');
  // Default view: the repo-root README rendered as text, until a file is picked.
  const viewPath = selected ?? rootReadme?.path ?? null;

  const onBranchChange = (next: string) => {
    setBranch(next);
    setSelected(null);
  };

  return (
    <div className='flex h-full min-h-0 flex-col bg-surface-raised md:flex-row'>
      <div className='flex max-h-[38%] min-h-0 shrink-0 flex-col border-b border-edge-default md:max-h-none md:w-64 md:border-b-0 md:border-r'>
        <div className='flex h-11 shrink-0 items-center gap-2 border-b border-edge-default bg-surface-sunken/50 px-3'>
          <IconBranch />
          <Select
            controlSize='sm'
            aria-label='Branch'
            value={branch}
            onChange={(e) => onBranchChange(e.target.value)}
            wrapperClassName='min-w-0 flex-1'
            className='font-mono text-xs'
            options={(branches.data?.length ? branches.data.map((b) => b.name) : [repo.default_branch]).map((name) => ({ value: name, label: name }))}
          />
        </div>
        <div className='min-h-0 flex-1 overflow-y-auto p-2'>
          <Subtree
            repo={repo.name}
            branch={branch}
            path=''
            depth={0}
            selected={viewPath}
            onSelect={setSelected}
          />
        </div>
      </div>

      <div className='min-h-0 min-w-0 flex-1'>
        <FileView repo={repo.name} branch={branch} path={viewPath} rootLoading={root.isLoading} empty={root.data?.length === 0} />
      </div>
    </div>
  );
}

/** Renders the entries at one path; only mounted when its parent folder is open. */
function Subtree({
  repo,
  branch,
  path,
  depth,
  selected,
  onSelect,
}: {
  repo: string;
  branch: string;
  path: string;
  depth: number;
  selected: string | null;
  onSelect(path: string): void;
}) {
  const t = useTree(repo, branch, path);

  if (t.isLoading) {
    return (
      <div role='status' aria-busy='true' aria-label={`Loading ${path || 'files'}`} className='space-y-1.5 px-2 py-1.5' style={{ paddingLeft: 8 + depth * 12 }}>
        {[64, 48, 72, 40].map((w, i) => (
          <div key={i} className='flex items-center gap-1.5'>
            <span className='skeleton-shimmer block h-3 w-3 rounded-sm' style={{ animationDelay: `${i * 60}ms` }} />
            <span className='skeleton-shimmer block h-2.5 rounded' style={{ width: `${w}%`, animationDelay: `${i * 60}ms` }} />
          </div>
        ))}
      </div>
    );
  }
  if (t.isError && !t.data) {
    return (
      <button type='button' onClick={() => t.refetch()} className='px-2 py-1.5 text-left text-[11px] text-rose-700 hover:underline dark:text-rose-300'>
        Couldn't list {path || 'files'} from Gitea — retry
      </button>
    );
  }
  if (!t.data?.length) {
    return <div className='px-2 py-1.5 text-xs text-content-subtle' style={{ paddingLeft: 8 + depth * 12 }}>{path ? 'Empty folder' : 'No files'}</div>;
  }

  const entries = [...t.data].sort((a, b) => {
    if (a.type !== b.type) return a.type === 'tree' ? -1 : 1;
    return a.path.localeCompare(b.path);
  });

  return (
    <ul>
      {entries.map((e) => (
        <TreeNode
          key={e.path}
          repo={repo}
          branch={branch}
          entry={e}
          depth={depth}
          selected={selected}
          onSelect={onSelect}
        />
      ))}
    </ul>
  );
}

const TREE_ROW = 'flex h-7 w-full items-center gap-1.5 rounded-md pr-2 text-left text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-500/40';

function TreeNode({
  repo,
  branch,
  entry,
  depth,
  selected,
  onSelect,
}: {
  repo: string;
  branch: string;
  entry: gitea.TreeEntry;
  depth: number;
  selected: string | null;
  onSelect(path: string): void;
}) {
  const [open, setOpen] = useState(false);
  const name = entry.path.split('/').pop() ?? entry.path;
  const pad = { paddingLeft: `${depth * 12 + 8}px` };

  if (entry.type === 'tree') {
    return (
      <li>
        <button
          type='button'
          onClick={() => setOpen((v) => !v)}
          style={pad}
          aria-expanded={open}
          className={cn(TREE_ROW, 'text-content hover:bg-surface-hover/60')}
        >
          <IconChevron open={open} />
          <IconFolder open={open} />
          <span className='truncate'>{name}</span>
        </button>
        {open
          ? (
            <Subtree
              repo={repo}
              branch={branch}
              path={entry.path}
              depth={depth + 1}
              selected={selected}
              onSelect={onSelect}
            />
          )
          : null}
      </li>
    );
  }

  const isActive = selected === entry.path;
  return (
    <li>
      <button
        type='button'
        onClick={() => onSelect(entry.path)}
        style={pad}
        aria-current={isActive ? 'true' : undefined}
        className={cn(TREE_ROW, isActive ? 'bg-brand-500/10 text-brand-700 dark:text-brand-300' : 'text-content hover:bg-surface-hover/60')}
      >
        {/* The chevron's width, so a file's icon lines up with a folder's. */}
        <span className='w-3 shrink-0' />
        <IconFile />
        <span className='truncate'>{name}</span>
      </button>
    </li>
  );
}

function FileView({
  repo,
  branch,
  path,
  rootLoading,
  empty,
}: {
  repo: string;
  branch: string;
  path: string | null;
  /** The root listing is still on its way, so whether there is a README to open is not known yet. */
  rootLoading: boolean;
  /** The branch holds no files at all. */
  empty: boolean;
}) {
  const f = useFile(repo, branch, path ?? undefined);

  if (!path && !rootLoading) {
    return (
      <Centered>
        <EmptyState
          bare
          compact
          title={empty ? 'No files yet' : 'Select a file'}
          description={empty ? `Nothing has been pushed to ${branch}. Clone the repository and push a first commit.` : 'Pick a file from the tree to view its contents.'}
        />
      </Centered>
    );
  }
  if (!path || f.isLoading) {
    return (
      <div role='status' aria-busy='true' aria-label={`Loading ${path ?? 'files'}`} className='flex h-full flex-col overflow-hidden'>
        <div className={PANE_HEADER}>
          <FilePath path={path ?? ''} />
        </div>
        <div className='space-y-2.5 p-5'>
          {[58, 82, 74, 40, 66, 90, 52, 30].map((w, i) => (
            <span key={i} className='skeleton-shimmer block h-2.5 rounded' style={{ width: `${w}%`, animationDelay: `${i * 45}ms` }} />
          ))}
        </div>
      </div>
    );
  }
  if (f.isError || !f.data) {
    return (
      <Centered>
        <EmptyState
          tone='error'
          bare
          compact
          title="Couldn't load the file from Gitea"
          description={f.error instanceof Error ? `${path} — ${f.error.message}` : path}
          action={<Button size='sm' variant='secondary' loading={f.isFetching} onClick={() => f.refetch()}>Retry</Button>}
        />
      </Centered>
    );
  }

  // Keyed by path: "Source" chosen for one file does not carry over to the next.
  return <FileContents key={path} data={f.data} path={path} repo={repo} branch={branch} />;
}

const PANE_HEADER = 'flex h-11 shrink-0 items-center justify-between gap-2 border-b border-edge-default bg-surface-sunken/50 px-4';

/** The message states of the file pane, in the middle of it. */
function Centered({ children }: { children: React.ReactNode }) {
  return <div className='flex h-full items-center justify-center p-6'>{children}</div>;
}

/** A path with its folders quiet and the file name readable; the folders give way first. */
function FilePath({ path }: { path: string }) {
  const at = path.lastIndexOf('/') + 1;
  return (
    <span className='flex min-w-0 font-mono text-xs' title={path}>
      {at ? <span className='truncate text-content-subtle'>{path.slice(0, at)}</span> : null}
      <span className='max-w-full shrink-0 truncate font-medium text-content'>{path.slice(at)}</span>
    </span>
  );
}

/** Rendered or source, for a Markdown file. */
function MarkdownMode({ raw, onChange }: { raw: boolean; onChange(raw: boolean): void }) {
  return (
    <div className='mr-1 w-36 shrink-0'>
      <Segmented value={raw ? 'source' : 'preview'} onChange={(v) => onChange(v === 'source')} options={[['preview', 'Preview'], ['source', 'Source']]} />
    </div>
  );
}

/**
 * One file, rendered as whatever it actually is.
 *
 * Four cases, in the order they have to be checked: an image is shown, bytes
 * are refused before anything tries to decode them as text, a file too large
 * for Monaco to tokenise without freezing the tab falls back to plain text,
 * and everything else goes to the editor.
 */
function FileContents(
  { data, path, repo, branch }: {
    data: gitea.FileContents;
    path: string;
    repo: string;
    branch: string;
  },
) {
  const decoded = useMemo(
    () => (data.encoding === 'base64' ? safeAtob(data.content) : data.content),
    [data],
  );
  const language = useMemo(() => languageForFilename(path), [path]);
  const name = path.split('/').pop() ?? path;
  const isMarkdown = language === 'markdown';
  // A README's images are written relative to the file. Pointed at Gitea's raw
  // endpoint through the console's own proxy they just load — including in a
  // private repository, and with no call to anyone else's CDN.
  const org = useGiteaOrg();
  const imageCtx = useMemo(
    // `repo` may be an `owner/name` address (a project's own organisation).
    () => ({ owner: gitea.parseRepoAddress(repo, org).owner, repo: gitea.repoShortName(repo), ref: branch, dir: dirOf(path) }),
    [org, repo, branch, path],
  );
  // Markdown opens rendered, the way every forge shows a README. The source is
  // one click away, because this is still a file browser.
  const [raw, setRaw] = useState(false);

  if (isImagePath(path) && data.encoding === 'base64') {
    return (
      <Shell path={path} meta='image'>
        <div className='flex h-full items-center justify-center bg-surface-sunken/40 p-6'>
          <img
            src={`data:${mimeForPath(path)};base64,${data.content}`}
            alt={name}
            className='max-h-full max-w-full rounded-md object-contain'
          />
        </div>
      </Shell>
    );
  }

  if (isBinaryPath(path) || looksBinary(decoded)) {
    return (
      <Shell path={path} meta='binary'>
        <Centered>
          <EmptyState
            bare
            compact
            title='Binary file'
            description={`${name} is not text, so there is nothing to show here. Open it in Gitea to download it.`}
          />
        </Centered>
      </Shell>
    );
  }

  if (isMarkdown && !raw) {
    return (
      <Shell path={path} action={<MarkdownMode raw={false} onChange={setRaw} />}>
        <div className='px-6 py-5'>
          <Markdown
            text={readmeHtmlToMarkdown(decoded)}
            className='text-[13px] leading-relaxed'
            images='show'
            resolveSrc={(src) => resolveReadmeImage(src, imageCtx)}
          />
        </div>
      </Shell>
    );
  }

  const lines = decoded.replace(/\n$/, '').split('\n');

  // Monaco tokenises the whole buffer up front, so a very large file would
  // hang the tab. Plain text has no such cost and is still readable.
  if (decoded.length > MAX_EDITOR_BYTES) {
    return (
      <Shell path={path} meta={`${lines.length} lines · shown as plain text`}>
        <pre className='w-max min-w-full whitespace-pre px-4 py-3 font-mono text-[12px] leading-[1.55] text-content'>
          {decoded}
        </pre>
      </Shell>
    );
  }

  return (
    <CodeEditor
      // Remount on path change: a new file is a new document, and reusing the
      // model would carry the previous file's folds and cursor into it.
      key={path}
      value={decoded}
      language={language}
      filename={name}
      title={<FilePath path={path} />}
      badge={displayTypeFor(path)}
      actions={isMarkdown ? <MarkdownMode raw onChange={setRaw} /> : undefined}
      readOnly
      minimap
      fill
    />
  );
}

/** The header and scrolling body the non-editor cases share with the editor's own. */
function Shell(
  { path, meta, action, children }: {
    path: string;
    meta?: string;
    action?: React.ReactNode;
    children: React.ReactNode;
  },
) {
  return (
    <div className='flex h-full min-w-0 flex-col overflow-hidden'>
      <div className={PANE_HEADER}>
        <FilePath path={path} />
        <div className='flex shrink-0 items-center gap-2'>
          {meta ? <span className='text-[11px] text-content-subtle'>{meta}</span> : null}
          {action}
        </div>
      </div>
      <div className='min-h-0 flex-1 overflow-auto'>{children}</div>
    </div>
  );
}

/** Enough of a MIME map to put an image in a data URL. */
function mimeForPath(path: string): string {
  const ext = (path.split('.').pop() ?? '').toLowerCase();
  if (ext === 'svg') return 'image/svg+xml';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'ico') return 'image/x-icon';
  return `image/${ext || 'png'}`;
}

/** Base64 → UTF-8 text (plain `atob` yields Latin-1 mojibake for emoji / box-drawing). */
function safeAtob(s: string): string {
  try {
    if (typeof atob !== 'function') return s;
    const bin = atob(s.replace(/\s/g, ''));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return s;
  }
}

/* ─────────── icons ─────────── */

function IconChevron({ open }: { open: boolean }) {
  return (
    <svg
      width='12'
      height='12'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2.5'
      strokeLinecap='round'
      strokeLinejoin='round'
      className={`shrink-0 text-content-subtle transition-transform ${open ? 'rotate-90' : ''}`}
      aria-hidden
    >
      <path d='m9 18 6-6-6-6' />
    </svg>
  );
}
function IconFolder({ open }: { open: boolean }) {
  return (
    <svg
      width='14'
      height='14'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2'
      strokeLinecap='round'
      strokeLinejoin='round'
      className='shrink-0 text-amber-500'
      aria-hidden
    >
      {open
        ? (
          <path d='M3 8h18l-2 10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5l2 3h7a1 1 0 0 1 1 1' />
        )
        : <path d='M4 5h5l2 3h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z' />}
    </svg>
  );
}
function IconFile() {
  return (
    <svg
      width='14'
      height='14'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2'
      strokeLinecap='round'
      strokeLinejoin='round'
      className='shrink-0 text-content-subtle'
      aria-hidden
    >
      <path d='M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z' />
      <path d='M14 2v6h6' />
    </svg>
  );
}
function IconBranch() {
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
      className='shrink-0 text-content-subtle'
      aria-hidden
    >
      <circle cx='6' cy='6' r='2.5' />
      <circle cx='6' cy='18' r='2.5' />
      <circle cx='18' cy='8' r='2.5' />
      <path d='M6 8.5v7' />
      <path d='M18 10.5a6 6 0 0 1-6 6H8.5' />
    </svg>
  );
}
