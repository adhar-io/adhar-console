import { assert, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import { renderToStaticMarkup } from 'npm:react-dom@^19.2.0/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { readPublishResult } from '../data/publish.ts'
import { HistoryList, PublishForm, PublishOutcome } from './publish-dialog.tsx'

/**
 * The publish dialog (design 0026 §6.4; W3-C1) as a person meets it: the
 * suggested home is filled in, and every outcome says in words what was (or
 * was not) written — above all that re-publishing an unchanged definition
 * made no commit.
 */

function render(ui: ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } })
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>)
}
const noop = () => {}
const YAML = 'apiVersion: argoproj.io/v1alpha1\nkind: WorkflowTemplate\nmetadata:\n  name: nightly\n  namespace: shop-dev\nspec: {}\n'

Deno.test('the form opens on the suggested home, as a pull request', () => {
  const html = render(<PublishForm text={YAML} namespaces={[{ namespace: 'shop-dev', role: 'environment', project: 'shop' }]} onCancel={noop} />)
  assertStringIncludes(html, 'value="project:shop"')
  assertStringIncludes(html, '<option value="pr" selected="">')
  assertStringIncludes(html, 'Open pull request')
  assertStringIncludes(html, 'Preview')
  assertStringIncludes(html, 'aria-label="History in Git"')
})

Deno.test('every outcome says what was written', () => {
  const none = render(<PublishOutcome result={readPublishResult({ mode: 'none', branch: 'main', unchanged: ['deploy/base/workflows/nightly.yaml'] })} />)
  assertStringIncludes(none, 'no commit and no pull request were made')
  assertStringIncludes(none, 'Unchanged:')
  const pr = render(<PublishOutcome result={readPublishResult({ mode: 'pr', branch: 'main', files: [{ path: 'deploy/base/workflows/nightly.yaml', action: 'create' }], pullRequest: { number: 7, url: 'http://g/7' } })} />)
  assertStringIncludes(pr, 'Opened pull request #7')
  assertStringIncludes(pr, 'href="http://g/7"')
  assertStringIncludes(pr, '+ deploy/base/workflows/nightly.yaml')
  const reused = render(<PublishOutcome result={readPublishResult({ mode: 'pr', reused: true, pullRequest: { number: 7 } })} />)
  assertStringIncludes(reused, 'already carries this change')
  const preview = render(<PublishOutcome result={readPublishResult({ mode: 'none', dryRun: true, branch: 'main', files: [{ path: 'a', action: 'update' }] })} />)
  assertStringIncludes(preview, 'Nothing was written')
  assert(!preview.includes('no commit and no pull request'), 'a preview is not "nothing changed"')
})

Deno.test('history lists open pull requests and the commits that touched the file', () => {
  const html = render(<HistoryList history={{ home: 'app:acme/shop', path: 'deploy/base/workflows/nightly.yaml', branch: 'main', commits: [{ sha: 'abcdef0123', message: 'Publish nightly', author: 'ana' }], open: [{ number: 3, title: 'Tune', author: 'bo' }] }} />)
  assertStringIncludes(html, 'aria-label="Open pull requests"')
  assertStringIncludes(html, '#3')
  assertStringIncludes(html, 'abcdef01')
  assertStringIncludes(html, 'Publish nightly')
  const empty = render(<HistoryList history={{ home: 'app:acme/shop', path: 'deploy/base/workflows/x.yaml', branch: 'main', commits: [], open: [] }} />)
  assertStringIncludes(empty, 'publishing creates it')
})
