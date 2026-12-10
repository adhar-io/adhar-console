import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { runViewTabs } from '../data/temporal-logs.ts'

/**
 * Design 0029 §8.7 (T2): the durable run view has a Logs tab, and it reads
 * step logs the way every other console log does — pods listed and logs
 * streamed through the gateway AS THE PERSON (`kube.list`, `useLogStream`),
 * never through a BFF route or a credential of the console's own.
 */

const tab = await Deno.readTextFile(new URL('./temporal-logs-tab.tsx', import.meta.url))
const view = await Deno.readTextFile(new URL('./temporal-run.tsx', import.meta.url))

Deno.test('both kinds of run have a Logs tab, after Timeline', () => {
  for (const interpreter of [true, false]) {
    const ids = runViewTabs(interpreter).map((t) => t.id)
    assertEquals(ids.indexOf('logs'), ids.indexOf('timeline') + 1, `interpreter=${interpreter}`)
  }
  assertEquals(runViewTabs(true)[0].id, 'graph')
})

Deno.test('the run view routes the logs tab to TemporalLogsTab with the run, its history and the selected node', () => {
  assert(/const tabs = runViewTabs\(interpreter\)/.test(view))
  assert(/active === 'logs' \? \(\s*<TemporalLogsTab\s+run=\{run\}\s+events=\{history\.events\}\s+interpreter=\{interpreter\}\s+node=\{node\}/.test(view))
})

Deno.test('step logs are read through the gateway as the person, nothing else', () => {
  assert(/kube\.list<StepPod>\(PODS, \{ namespace: ns, labelSelector: ids\.data!\.selector, cluster \}\)/.test(tab), 'pods listed as the person')
  assert(/useLogStream\(\{ namespace: ns, cluster, sources,/.test(tab), 'logs streamed as the person')
  assert(/useAccessReview\(canResource\(PODS, 'get', \{ namespace: ns, subresource: 'log' \}\)\)/.test(tab), 'get pods/log asked first')
  assert(!/\bfetch\(|\bbff\(|\/api\/workflows/.test(tab), 'no BFF or direct fetch: the Temporal BFF has no logs and no pod access')
})

Deno.test('a code workflow says it has no pod rather than showing an empty console', () => {
  assert(/if \(!interpreter\) \{\s*return \(\s*<EmptyState[\s\S]*?title="A code workflow has no step pods"/.test(tab))
  assert(/attempt\.kind === 'code' \? \(\s*<EmptyState compact title="This step started a code workflow"/.test(tab))
})
