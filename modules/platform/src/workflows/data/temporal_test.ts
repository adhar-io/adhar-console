import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { decodePayload, decodePayloads, formatTemporalRef, parseTemporalRef, readExecution, readStatus, readTemporalCapabilities } from './temporal.ts'
import { parseRunRef } from '../views/common.tsx'

/**
 * Design 0029 §8.1–§8.2 (T2-C1): the Temporal capability (never a service
 * identity, INV-T1), run references in the URL, and Temporal's JSON as the
 * frontend's HTTP API returns it (go.temporal.io/api v1.64.3).
 */

const b64 = (s: string) => btoa(s)
const json = (v: unknown) => ({ metadata: { encoding: b64('json/plain') }, data: b64(JSON.stringify(v)) })

Deno.test('execution status reads from the enum name, the short name and the number', () => {
  assertEquals(readStatus('WORKFLOW_EXECUTION_STATUS_CONTINUED_AS_NEW'), 'ContinuedAsNew')
  assertEquals(readStatus('Running'), 'Running')
  assertEquals(readStatus(3), 'Failed')
  assertEquals(readStatus('Cancelled'), 'Canceled')
  assertEquals(readStatus('WORKFLOW_EXECUTION_STATUS_UNSPECIFIED'), 'Unknown')
  assertEquals(readStatus(null), 'Unknown')
})

Deno.test('payloads decode only as JSON (no codec server)', () => {
  assertEquals(decodePayload(json({ a: 1 })), { a: 1 })
  assertEquals(decodePayload({ metadata: { encoding: b64('binary/protobuf') }, data: b64('x') }), undefined)
  assertEquals(decodePayloads({ payloads: [json('x'), json(2)] }), ['x', 2])
  assertEquals(decodePayload('shorthand'), 'shorthand')
})

Deno.test('an execution reads its search attributes', () => {
  const r = readExecution({
    execution: { workflowId: 'deploy-1', runId: 'abcd-1234' },
    type: { name: 'adhar.interpreter' },
    status: 'WORKFLOW_EXECUTION_STATUS_RUNNING',
    startTime: '2026-12-10T10:00:00Z',
    historyLength: '42',
    searchAttributes: { indexedFields: { AdharDefinition: json('deploy'), AdharSubmitter: json('alice'), AdharAwaiting: json(['gate']) } },
  }, 'shop-dev', 'canvas')
  assertEquals(r?.definition, 'deploy')
  assertEquals(r?.submitter, 'alice')
  assertEquals(r?.awaiting, 'gate')
  assertEquals(r?.historyLength, 42)
  assertEquals(r?.namespace, 'shop-dev')
  assertEquals(readExecution({ execution: { workflowId: 'x' } }, 'n', 'code'), null)
})

Deno.test('temporal run refs round-trip, ids with slashes included', () => {
  const ref = { namespace: 'shop-dev', scope: 'code' as const, workflowId: 'orders/42:retry', runId: '0193ab12-aaaa-bbbb' }
  const s = formatTemporalRef(ref)
  assertEquals(parseTemporalRef(s), { engine: 'temporal', ...ref })
  assertEquals(parseTemporalRef('temporal:shop-dev/other/x'), undefined)
  assertEquals(parseTemporalRef('temporal:Bad_NS/code/x'), undefined)
  assertEquals(parseTemporalRef('temporal:ns/code/x/not a run id'), undefined)
})

Deno.test('parseRunRef tells the engines apart', () => {
  assertEquals(parseRunRef('shop-dev/deploy-abc'), { engine: 'argo', namespace: 'shop-dev', name: 'deploy-abc' })
  assertEquals(parseRunRef('temporal:shop-dev/canvas/deploy')?.engine, 'temporal')
  assertEquals(parseRunRef('temporal:shop-dev/bogus/deploy'), undefined)
  assertEquals(parseRunRef('nope'), undefined)
})

Deno.test('the Temporal capability never claims a service identity (INV-T1)', () => {
  assertEquals(readTemporalCapabilities({ installed: true, identity: 'service' }).identity, 'none')
  assertEquals(readTemporalCapabilities({ installed: true, identity: 'user', namespaces: ['a', 3] }), { installed: true, reachable: false, identity: 'user', interpreter: false, namespaces: ['a'], archival: false })
  assert(!readTemporalCapabilities(undefined).installed)
})
