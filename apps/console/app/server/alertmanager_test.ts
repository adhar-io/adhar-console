import { assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import { alertKey, alertSubject, cleanAnnotation, levelOf, sourceOf, toNotification } from './alertmanager.ts'

const firing = {
  status: 'firing' as const,
  labels: { alertname: 'AdharNamespaceBudgetExceeded', namespace: 'team-payments', severity: 'critical', adhar_component: 'cost-governance' },
  annotations: { summary: 'team-payments is over its monthly budget', description: 'Projected 130%.' },
  startsAt: '2026-09-22T10:00:00Z',
  fingerprint: 'abc123',
}

Deno.test('a critical firing alert becomes an error-level notification for everyone', () => {
  const n = toNotification(firing)
  assertEquals(n.kind, 'error')
  assertEquals(n.severity, 'critical')
  assertEquals(n.audience, undefined) // platform-wide
  assertStringIncludes(n.title, 'over its monthly budget')
  assertEquals(n.target?.id, 'team-payments')
})

Deno.test('a cost alert files under platform, a policy alert under policy', () => {
  assertEquals(sourceOf(firing), 'platform')
  assertEquals(sourceOf({ labels: { alertname: 'KyvernoPolicyViolation' } }), 'policy')
  assertEquals(sourceOf({ labels: { alertname: 'KubeNodeNotReady' } }), 'system')
})

Deno.test('resolution is a distinct success entry, not an overwrite of the firing one', () => {
  // The regression this guards: keying only on the fingerprint made "resolved"
  // replace "firing", so the timeline lost the fact that anything had fired.
  const resolved = { ...firing, status: 'resolved' as const, endsAt: '2026-09-22T11:00:00Z' }
  const f = toNotification(firing)
  const r = toNotification(resolved)
  assertEquals(r.kind, 'success')
  assertStringIncludes(r.title, 'Resolved:')
  assertEquals(f.key, 'alertmanager:abc123:1790071200:firing')
  assertEquals(r.key, 'alertmanager:abc123:1790071200:resolved')
  assertEquals(r.at, '2026-09-22T11:00:00Z')
})

Deno.test('re-delivery of the same occurrence carries the same key; a re-fire does not', () => {
  // Alertmanager re-delivers an occurrence with its own startsAt every repeat
  // interval; a new occurrence of the same alert starts later. Keyed by
  // fingerprint alone, a re-fire within the de-dupe window was dropped.
  assertEquals(toNotification(firing).key, toNotification({ ...firing, annotations: { summary: 'again' } }).key)
  assertEquals(toNotification({ ...firing, startsAt: '2026-09-22T22:00:00Z' }).key, 'alertmanager:abc123:1790114400:firing')
  assertEquals(alertKey({ ...firing, startsAt: '0001-01-01T00:00:00Z' }), 'alertmanager:abc123:firing')
  assertEquals(alertKey({ ...firing, startsAt: undefined }), 'alertmanager:abc123:firing')
})

Deno.test('a pod alert names the pod in its title, target and body', () => {
  const n = toNotification({
    status: 'firing',
    labels: { alertname: 'KubePodNotReady', namespace: 'adhar-system', pod: 'web-1', severity: 'warning' },
    annotations: {
      summary: 'Pod has been in a non-ready state for more than 15 minutes.',
      description: 'Pod adhar-system/web-1 has been in a non-ready state for longer than 15 minutes on cluster .',
      runbook_url: 'https://runbooks/podnotready',
    },
    startsAt: '2026-12-24T10:00:00Z',
    fingerprint: 'f',
  })
  assertEquals(n.title, 'KubePodNotReady · Pod adhar-system/web-1')
  assertEquals(n.target, { type: 'pod', id: 'adhar-system/web-1', label: 'adhar-system/web-1' })
  assertEquals(n.description, 'Pod has been in a non-ready state for more than 15 minutes.\nPod adhar-system/web-1 has been in a non-ready state for longer than 15 minutes.\nRunbook: https://runbooks/podnotready')
  assertEquals((n.alert as { runbook?: string; status?: string }).runbook, 'https://runbooks/podnotready')
  assertEquals((n.alert as { status?: string }).status, 'firing')
})

Deno.test('a summary that already names its object stays the title', () => {
  const n = toNotification({ status: 'firing', labels: { alertname: 'X', namespace: 'ns', deployment: 'api' }, annotations: { summary: 'api has no replicas' } })
  assertEquals(n.title, 'api has no replicas')
  assertEquals(n.target?.type, 'deployment')
})

Deno.test('alertSubject: the object, not the exporter that reported it', () => {
  // Label sets as they reached the feed on Kind (2026-12-24): kube-state-metrics
  // adds its own pod to every series about a Job or Deployment.
  const ksm = { job: 'kube-state-metrics', pod: 'prometheus-kube-state-metrics-699565d87b-cxsh6', container: 'kube-state-metrics', service: 'prometheus-kube-state-metrics', instance: '10.244.0.183:8080', namespace: 'adhar-system' }
  assertEquals(alertSubject({ ...ksm, job_name: 'nexus-reconcile-29968740' })?.label, 'adhar-system/nexus-reconcile-29968740')
  assertEquals(alertSubject({ ...ksm, deployment: 'nexus-oauth2-proxy' }), { kind: 'Deployment', name: 'nexus-oauth2-proxy', label: 'adhar-system/nexus-oauth2-proxy' })
  assertEquals(alertSubject({ ...ksm, namespace: 'test', poddisruptionbudget: 'reactapp' })?.kind, 'PodDisruptionBudget')
  // A crash-looping pod is the subject: its container is not the scrape job.
  assertEquals(alertSubject({ ...ksm, pod: 'nexus-oauth2-proxy-7578c7cf6f-pgpz8', container: 'identity' })?.label, 'adhar-system/nexus-oauth2-proxy-7578c7cf6f-pgpz8')
  assertEquals(alertSubject({ job: 'kube-state-metrics', pod: 'web-1', namespace: 'dev' })?.label, 'dev/web-1')
  // node-exporter: the machine it scrapes.
  assertEquals(alertSubject({ job: 'node-exporter', pod: 'prometheus-prometheus-node-exporter-lrgtn', container: 'node-exporter', service: 'prometheus-prometheus-node-exporter', instance: '172.18.0.2:9100', namespace: 'adhar-system' }), { kind: 'Target', name: '172.18.0.2:9100', label: '172.18.0.2:9100' })
  assertEquals(alertSubject({ name: 'prometheus-kube-prometheus-alertmanager', resource: 'Alertmanager', namespace: 'adhar-system' })?.kind, 'Alertmanager')
  assertEquals(alertSubject({ job: 'kubelet', service: 'prometheus-kube-prometheus-kubelet', namespace: 'kube-system' })?.kind, 'Service')
  assertEquals(alertSubject({ namespace: 'ns', pod: 'p', deployment: 'd' })?.label, 'ns/d')
  // TargetDown on a PodMonitor: only the scrape job says which target.
  const td = toNotification({ status: 'firing', labels: { alertname: 'TargetDown', job: 'adhar-system/argocd', namespace: 'adhar-system' }, annotations: { summary: 'One or more targets are unreachable.' } })
  assertEquals([td.title, td.target?.type], ['TargetDown · Scrape job adhar-system/argocd', 'scrape-job'])
  assertEquals(alertSubject({ namespace: 'monitoring', node: 'worker-1' }), { kind: 'Node', name: 'worker-1', label: 'worker-1' })
  assertEquals(alertSubject({ namespace: 'ns', persistentvolumeclaim: 'data' })?.kind, 'PersistentVolumeClaim')
  assertEquals(alertSubject({ namespace: 'ns' }), null)
})

Deno.test('cleanAnnotation drops an empty "on cluster" hole and nothing else', () => {
  assertEquals(cleanAnnotation('down for 15 minutes on cluster .'), 'down for 15 minutes.')
  assertEquals(cleanAnnotation('down on cluster prod.'), 'down on cluster prod.')
  assertEquals(cleanAnnotation(undefined), undefined)
})

Deno.test('severity maps warning→high, info→low, unknown→medium', () => {
  assertEquals(levelOf({ status: 'firing', labels: { severity: 'warning' } }).severity, 'high')
  assertEquals(levelOf({ status: 'firing', labels: { severity: 'info' } }).severity, 'low')
  assertEquals(levelOf({ status: 'firing', labels: {} }).severity, 'medium')
})

Deno.test('an alert with no fingerprint still produces a notification, just without a de-dupe key', () => {
  const n = toNotification({ status: 'firing', labels: { alertname: 'X' } })
  assertEquals(n.key, undefined)
  assertEquals(n.title, 'X')
})

Deno.test('an occurrence-keyed alert is de-duped for good; a fingerprint-only one keeps the window', async () => {
  // The window is measured on `at`, which for an alert is when it STARTED:
  // an alert firing for more than 6 h became a new entry on every re-delivery.
  const { handleAlertmanagerWebhook } = await import('./alertmanager.ts')
  const prev = Deno.env.get('ALERTMANAGER_WEBHOOK_TOKEN')
  Deno.env.set('ALERTMANAGER_WEBHOOK_TOKEN', 't')
  const seen: Array<[string | undefined, boolean | undefined]> = []
  try {
    await handleAlertmanagerWebhook(
      new Request('http://console/api/alerts/alertmanager', {
        method: 'POST',
        headers: { authorization: 'Bearer t' },
        body: JSON.stringify({ alerts: [firing, { ...firing, startsAt: undefined, fingerprint: 'nostart' }] }),
      }),
      {
        openStore: () => Promise.resolve({} as never),
        namespaceOrgs: () => Promise.resolve(new Map()),
        tenantOfOrg: () => Promise.resolve(null),
        emit: (_s, doc, _by, opts) => {
          seen.push([doc.key, opts?.dedupeForever])
          return Promise.resolve({ id: 'x', created: true })
        },
        observe: () => {},
      },
    )
  } finally {
    if (prev === undefined) Deno.env.delete('ALERTMANAGER_WEBHOOK_TOKEN')
    else Deno.env.set('ALERTMANAGER_WEBHOOK_TOKEN', prev)
  }
  assertEquals(seen, [['alertmanager:abc123:1790071200:firing', true], ['alertmanager:nostart:firing', false]])
})
