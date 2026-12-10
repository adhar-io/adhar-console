import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button, Field, Input, Modal, Select, Textarea } from '@adhar/shell-ui'
import { formatRelative } from '@adhar/utils'
import { useWorkflowCluster } from '../data/hooks.ts'
import { definitionHead, type DefinitionHistory, getDefinitionHistory, homeLooksValid, publishDefinitions, type PublishMode, type PublishResult, suggestHomes } from '../data/publish.ts'
import type { ScopeNamespace } from '../data/scope.ts'

/**
 * Publish (design 0026 §6.4; W3-C1): the designer's definition goes to its
 * home repository — an application's `deploy/base/workflows/` or a project's
 * `automation/workflows/` — as a pull request authored by YOU (or, when you
 * choose and the branch allows it, a commit to the default branch). Argo CD
 * deploys it from there; the console never applies a published definition
 * itself.
 *
 * "Preview" asks the server for the plan without writing; re-publishing an
 * unchanged definition writes nothing and says so. The history panel lists
 * the commits that touched the file and the open pull requests changing it.
 */

export interface PublishFormProps {
  text: string
  namespaces: readonly ScopeNamespace[]
  onPublished?(r: PublishResult): void
  onCancel(): void
}

const MODES: { value: PublishMode; label: string }[] = [
  { value: 'pr', label: 'Open a pull request (reviewed before it deploys)' },
  { value: 'commit', label: 'Commit to the default branch (where the branch allows it)' },
]

export function PublishForm({ text, namespaces, onPublished, onCancel }: PublishFormProps) {
  const { cluster } = useWorkflowCluster()
  const head = useMemo(() => definitionHead(text), [text])
  const homes = useMemo(() => suggestHomes(head, namespaces), [head, namespaces])
  const [home, setHome] = useState(homes[0] ?? '')
  const [mode, setMode] = useState<PublishMode>('pr')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState<'preview' | 'publish' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<PublishResult | null>(null)
  const valid = homeLooksValid(home)

  const send = async (dryRun: boolean) => {
    setBusy(dryRun ? 'preview' : 'publish')
    setError(null)
    try {
      const r = await publishDefinitions({ home, yaml: text, mode, ...(title ? { title } : {}), ...(description ? { description } : {}), ...(dryRun ? { dryRun } : {}) }, cluster)
      setResult(r)
      if (!dryRun) onPublished?.(r)
    } catch (e) {
      // Gitea, the path rules and the "no account" refusal speak here, in their own words.
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="space-y-4">
      <Field label="Home" hint="app:ORG/REPO or project:[ORG/]NAME">
        <Input aria-label="Home" list="publish-homes" value={home} placeholder="app:acme/shop" onChange={(e) => setHome(e.currentTarget.value.trim())} />
        <datalist id="publish-homes">{homes.map((h) => <option key={h} value={h} />)}</datalist>
        {home && !valid ? <p className="mt-1 text-xs text-rose-600">Not a home: app:ORG/REPO (the application's repository) or project:NAME.</p> : null}
      </Field>
      <Field label="How">
        <Select aria-label="How to publish" value={mode} onChange={(e) => setMode(e.currentTarget.value as PublishMode)} options={MODES} />
      </Field>
      <Field label="Title" hint="optional">
        <Input aria-label="Title" value={title} placeholder={head.name ? `Publish ${(head.kind ?? 'definition').toLowerCase()} ${head.name}` : ''} onChange={(e) => setTitle(e.currentTarget.value)} />
      </Field>
      <Field label="Description" hint="optional">
        <Textarea aria-label="Description" rows={3} value={description} onChange={(e) => setDescription(e.currentTarget.value)} />
      </Field>
      <p className="text-xs text-content-subtle">
        Committed as you, in your Gitea account. The definition is stored without its cluster metadata, stamped with <span className="font-mono">adhar.io/source</span> and <span className="font-mono">adhar.io/spec-hash</span>; Argo CD deploys it once it is on the default branch.
      </p>
      {error ? <p role="alert" className="rounded-md bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">{error}</p> : null}
      {result ? <PublishOutcome result={result} /> : null}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onCancel}>{result && !result.dryRun ? 'Close' : 'Cancel'}</Button>
        <Button variant="secondary" onClick={() => void send(true)} disabled={!valid || busy !== null} loading={busy === 'preview'}>Preview</Button>
        <Button onClick={() => void send(false)} disabled={!valid || busy !== null} loading={busy === 'publish'}>{mode === 'pr' ? 'Open pull request' : 'Commit'}</Button>
      </div>
      {valid && head.kind && head.name ? <DefinitionHistoryPanel home={home} kind={head.kind} name={head.name} /> : null}
    </div>
  )
}

/** What the server did (or, for a preview, would do). */
export function PublishOutcome({ result }: { result: PublishResult }) {
  const r = result
  const headline = r.dryRun
    ? r.files.length ? `Preview: ${r.files.length} file${r.files.length === 1 ? '' : 's'} would change on ${r.branch}. Nothing was written.` : `Preview: nothing would change on ${r.branch}.`
    : r.mode === 'none'
    ? 'Nothing changed: the definition in Git is already this one, so no commit and no pull request were made.'
    : r.mode === 'pr'
    ? r.reused ? `Your open pull request #${r.pullRequest?.number} already carries this change.` : `Opened pull request #${r.pullRequest?.number}.`
    : `Committed to ${r.branch}.`
  const link = r.pullRequest?.url ?? r.commitUrl
  return (
    <div role="status" className="space-y-2 rounded-md border border-edge-default bg-surface-sunken px-3 py-2 text-xs">
      <p className="font-medium text-content">
        {headline}
        {link ? <> <a className="text-brand-700 hover:underline dark:text-brand-300" href={link} target="_blank" rel="noreferrer">{r.pullRequest ? 'Open the pull request' : 'Open the commit'}</a></> : null}
      </p>
      {r.files.length ? (
        <ul className="space-y-0.5 font-mono text-content-muted">
          {r.files.map((f) => <li key={f.path}>{f.action === 'create' ? '+' : '~'} {f.path}{f.specHash ? <span className="text-content-subtle"> {f.specHash.slice(0, 15)}…</span> : null}</li>)}
        </ul>
      ) : null}
      {r.unchanged.length ? <p className="text-content-subtle">Unchanged: <span className="font-mono">{r.unchanged.join(', ')}</span></p> : null}
      {r.warnings.map((w) => <p key={w} className="text-amber-800 dark:text-amber-300">{w}</p>)}
    </div>
  )
}

/** The definition's history in its home: commits that touched its file, and the open pull requests changing it. */
export function DefinitionHistoryPanel({ home, kind, name }: { home: string; kind: string; name: string }) {
  const { cluster } = useWorkflowCluster()
  const q = useQuery({
    queryKey: ['workflows', 'publish-history', cluster ?? '', home, kind, name],
    queryFn: () => getDefinitionHistory({ home, kind, name, limit: 20 }, cluster),
    retry: false,
    staleTime: 15_000,
  })
  return (
    <section aria-label="History in Git" className="space-y-2 border-t border-edge-subtle pt-3">
      <h3 className="text-xs font-semibold text-content">History in Git</h3>
      {q.isLoading ? <p className="text-xs text-content-subtle">Reading the repository as you…</p> : q.error ? (
        <p className="text-xs text-content-subtle">{q.error instanceof Error ? q.error.message : String(q.error)}</p>
      ) : q.data ? <HistoryList history={q.data} /> : null}
    </section>
  )
}

export function HistoryList({ history }: { history: DefinitionHistory }) {
  const h = history
  if (!h.commits.length && !h.open.length) return <p className="text-xs text-content-subtle">Not in <span className="font-mono">{h.path || 'the repository'}</span> yet: publishing creates it.</p>
  return (
    <div className="space-y-2 text-xs">
      <p className="font-mono text-content-subtle">{h.path} on {h.branch}</p>
      {h.open.length ? (
        <ul aria-label="Open pull requests" className="space-y-0.5">
          {h.open.map((p) => (
            <li key={p.number}>
              <span className="mr-1 rounded bg-amber-500/15 px-1 text-[10px] font-semibold text-amber-800 dark:text-amber-300">open</span>
              {p.url ? <a className="text-brand-700 hover:underline dark:text-brand-300" href={p.url} target="_blank" rel="noreferrer">#{p.number}</a> : `#${p.number}`} {p.title ?? ''}
              {p.author ? <span className="text-content-subtle"> by {p.author}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {h.commits.length ? (
        <ul aria-label="Commits" className="space-y-0.5">
          {h.commits.map((c) => (
            <li key={c.sha}>
              {c.url ? <a className="font-mono text-brand-700 hover:underline dark:text-brand-300" href={c.url} target="_blank" rel="noreferrer">{c.sha.slice(0, 8)}</a> : <span className="font-mono">{c.sha.slice(0, 8)}</span>} {c.message}
              <span className="text-content-subtle">{c.author ? ` · ${c.author}` : ''}{c.date ? ` · ${formatRelative(c.date)}` : ''}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

export function PublishDialog(props: PublishFormProps & { name: string }) {
  return (
    <Modal open onClose={props.onCancel} width="lg" title={`Publish ${props.name}`} description="To its home repository in Git, as you. Argo CD deploys it from there.">
      <PublishForm {...props} />
    </Modal>
  )
}
