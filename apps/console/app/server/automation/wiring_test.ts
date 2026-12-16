import { assertEquals, assertRejects } from 'jsr:@std/assert@1'
import { apiServerFetchImpersonating, impersonationHeaderList, type K8sIdentity } from '../k8s/gateway.ts'
import { notifySignalListeners, onPlatformSignal } from '../events/platform-events.ts'
import { type AlertmanagerDeps, handleAlertmanagerWebhook, onAlert } from '../alertmanager.ts'
import type { Store } from '../workspace/store.ts'

const alice: K8sIdentity = { token: '', user: { id: 'u-1', name: 'Alice', email: 'a@x', username: 'alice', groups: ['org-acme', 'ws-team-acme.web'] } }

Deno.test('impersonation headers: the SA bearer, the person and their groups — and nothing a caller supplied', () => {
  const h = impersonationHeaderList(alice, 'sa-token', {
    'content-type': 'application/json',
    Authorization: 'Bearer stolen',
    'Impersonate-User': 'system:admin',
    'impersonate-group': 'system:masters',
  })
  assertEquals(h, [
    ['content-type', 'application/json'],
    ['authorization', 'Bearer sa-token'],
    ['Impersonate-User', 'oidc:alice'],
    ['Impersonate-Group', 'oidc:org-acme'],
    ['Impersonate-Group', 'oidc:ws-team-acme.web'],
    ['accept', 'application/json'],
  ])
})

Deno.test("impersonation is refused in service mode — never a call with the console's own rights", async () => {
  const prev = Deno.env.get('K8S_AUTH_MODE')
  Deno.env.set('K8S_AUTH_MODE', 'service')
  try {
    await assertRejects(() => apiServerFetchImpersonating(alice, '/api/v1/namespaces'), Error, 'K8S_AUTH_MODE=service')
  } finally {
    if (prev === undefined) Deno.env.delete('K8S_AUTH_MODE')
    else Deno.env.set('K8S_AUTH_MODE', prev)
  }
})

Deno.test('platform-event listeners: each gets every signal; one failing does not stop the others', () => {
  const seen: string[] = []
  const a = onPlatformSignal(() => {
    throw new Error('boom')
  })
  const b = onPlatformSignal((_o, s, src) => seen.push(`${src}:${s.signature}`))
  notifySignalListeners({ metadata: { name: 'x' } }, { signature: 's1', doc: { kind: 'info', source: 'system', title: 't' } } as never, 'tekton')
  a()
  b()
  notifySignalListeners({ metadata: { name: 'x' } }, { signature: 's2', doc: { kind: 'info', source: 'system', title: 't' } } as never, 'tekton')
  assertEquals(seen, ['tekton:s1'])
})

Deno.test('the Alertmanager receiver hands each alert to listeners with its organisation (never Watchdog)', async () => {
  const prev = Deno.env.get('ALERTMANAGER_WEBHOOK_TOKEN')
  Deno.env.set('ALERTMANAGER_WEBHOOK_TOKEN', 'secret-token')
  const seen: Array<[string | undefined, string | null]> = []
  const off = onAlert((a, org) => seen.push([a.labels?.alertname, org]))
  const deps: AlertmanagerDeps = {
    openStore: (tenant) => Promise.resolve({ tenant } as unknown as Store),
    namespaceOrgs: () => Promise.resolve(new Map([['acme-dev', 'acme']])),
    tenantOfOrg: (slug) => Promise.resolve(slug === 'acme' ? 't-acme' : null),
    emit: () => Promise.resolve({ id: '1', created: true }),
    observe: () => {},
  }
  try {
    const alerts = [{ alertname: 'A', namespace: 'acme-dev' }, { alertname: 'Watchdog' }, { alertname: 'N', organisation: 'acme' }, {
      alertname: 'K',
      namespace: 'kube-system',
      organisation: 'acme',
    }]
    const res = await handleAlertmanagerWebhook(
      new Request('http://console/api/alerts/alertmanager', {
        method: 'POST',
        headers: { authorization: 'Bearer secret-token' },
        body: JSON.stringify({ alerts: alerts.map((labels) => ({ status: 'firing', labels })) }),
      }),
      deps,
    )
    assertEquals(res.status, 200)
    // the namespace decides (kube-system is the platform's, whatever the label says); the label counts only without one
    assertEquals(seen, [['A', 'acme'], ['N', 'acme'], ['K', null]])
  } finally {
    off()
    if (prev === undefined) Deno.env.delete('ALERTMANAGER_WEBHOOK_TOKEN')
    else Deno.env.set('ALERTMANAGER_WEBHOOK_TOKEN', prev)
  }
})
