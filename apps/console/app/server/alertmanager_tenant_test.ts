import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import {
  type AlertmanagerDeps,
  alertOrganisation,
  handleAlertmanagerWebhook,
} from './alertmanager.ts'
import type { Store } from './workspace/store.ts'

// Every alert landed in ONE tenant (ALERTMANAGER_TENANT ?? 'default'): an
// organisation never saw its own alerts and the platform organisation saw
// everyone's (2026-11-29).

const nsOrgs = new Map([['acme-dev', 'acme'], ['globex-prod', 'globex']])
const tenants: Record<string, string> = {
  acme: 'acme-x1y2z',
  globex: 'globex-a9b8c',
  adhar: 'default',
}

Deno.test('alerts: the namespace decides the organisation; an organisation label only counts without one', () => {
  const of = (ns: string) => nsOrgs.get(ns)
  assertEquals(alertOrganisation({ labels: { namespace: 'acme-dev' } }, of), 'acme')
  // A rule cannot claim another organisation for an alert about a namespace.
  assertEquals(
    alertOrganisation({ labels: { namespace: 'acme-dev', organisation: 'globex' } }, of),
    'acme',
  )
  assertEquals(
    alertOrganisation({ labels: { namespace: 'adhar-system', organisation: 'globex' } }, of),
    null,
  )
  assertEquals(alertOrganisation({ labels: { organisation: 'globex' } }, of), 'globex')
  assertEquals(alertOrganisation({ labels: { label_adhar_io_organisation: 'acme' } }, of), 'acme')
  assertEquals(alertOrganisation({ labels: { alertname: 'KubeNodeNotReady' } }, of), null)
})

async function deliver(
  alerts: Array<{ labels: Record<string, string> }>,
): Promise<Array<{ tenant: string; title: string }>> {
  const prev = Deno.env.get('ALERTMANAGER_WEBHOOK_TOKEN')
  Deno.env.set('ALERTMANAGER_WEBHOOK_TOKEN', 'secret-token')
  const written: Array<{ tenant: string; title: string }> = []
  const deps: AlertmanagerDeps = {
    openStore: (tenant) => Promise.resolve({ tenant } as unknown as Store),
    namespaceOrgs: () => Promise.resolve(nsOrgs),
    tenantOfOrg: (slug) => Promise.resolve(tenants[slug] ?? null),
    emit: (store, doc) => {
      written.push({ tenant: store.tenant, title: doc.title })
      return Promise.resolve({ id: String(written.length), created: true })
    },
    observe: () => {},
  }
  try {
    const res = await handleAlertmanagerWebhook(
      new Request('http://console/api/alerts/alertmanager', {
        method: 'POST',
        headers: { authorization: 'Bearer secret-token' },
        body: JSON.stringify({ alerts: alerts.map((a) => ({ status: 'firing', ...a })) }),
      }),
      deps,
    )
    assertEquals(res.status, 200)
    return written
  } finally {
    if (prev === undefined) Deno.env.delete('ALERTMANAGER_WEBHOOK_TOKEN')
    else Deno.env.set('ALERTMANAGER_WEBHOOK_TOKEN', prev)
  }
}

Deno.test("alerts: each alert is stored in its organisation's tenant, platform alerts in the platform's", async () => {
  const written = await deliver([
    { labels: { alertname: 'A', namespace: 'acme-dev' } },
    { labels: { alertname: 'G', namespace: 'globex-prod' } },
    { labels: { alertname: 'N', namespace: 'kube-system' } },
    { labels: { alertname: 'U', organisation: 'unknown-org' } },
  ])
  assertEquals(written.map((w) => [w.title, w.tenant]), [
    ['A', 'acme-x1y2z'],
    ['G', 'globex-a9b8c'],
    ['N', 'default'],
    ['U', 'default'],
  ])
})

/* ── adhar design 0030: the Mimir ruler's tenant, and a rule's spoofed labels ── */

Deno.test("alerts: the Mimir ruler's tenant wins over the namespace a rule wrote", () => {
  const of = (ns: string) => nsOrgs.get(ns)
  assertEquals(
    alertOrganisation({ labels: { adhar_ruler_tenant: 'acme', namespace: 'globex-prod' } }, of),
    'acme',
  )
  assertEquals(alertOrganisation({ labels: { adhar_ruler_tenant: 'globex' } }, of), 'globex')
})

// What reached Alertmanager in a Kind cluster running this lane's manifests
// (2026-12-02), namespaces renamed to this file's fixture: acme's Mimir rule set
// namespace/organisation/adhar_ruler_tenant
// to globex's and the per-organisation loader overrode the last two; acme's
// Prometheus rule did the same and Prometheus pinned `namespace` to acme-dev
// and dropped adhar_ruler_tenant; the platform rule copied into every tenant
// fired once per organisation; an adhar-system rule named an organisation.
const CAPTURED: Array<{ labels: Record<string, string> }> = [
  { labels: { alertname: 'AcmeSpoofsGlobex', adhar_ruler_tenant: 'acme', organisation: 'acme', namespace: 'globex-prod' } },
  { labels: { alertname: 'AcmeSeesItself', adhar_ruler_tenant: 'acme', organisation: 'acme' } },
  { labels: { alertname: 'EveryTenant', adhar_ruler_tenant: 'acme', organisation: 'acme', cluster: 'management' } },
  { labels: { alertname: 'EveryTenant', adhar_ruler_tenant: 'globex', organisation: 'globex', cluster: 'management' } },
  { labels: { alertname: 'AcmePromSpoofsGlobex', namespace: 'acme-dev', organisation: 'globex' } },
  { labels: { alertname: 'PlatformAboutGlobex', organisation: 'globex' } },
]

Deno.test('alerts: a spoofed namespace, organisation or ruler tenant never files an alert under another organisation', async () => {
  const written = await deliver(CAPTURED)
  assertEquals(written.map((w) => [w.title, w.tenant]), [
    ['AcmeSpoofsGlobex', 'acme-x1y2z'],
    ['AcmeSeesItself', 'acme-x1y2z'],
    ['EveryTenant', 'acme-x1y2z'],
    ['EveryTenant', 'globex-a9b8c'],
    ['AcmePromSpoofsGlobex', 'acme-x1y2z'],
    // The platform's own rule (adhar-system, no namespace): its organisation label.
    ['PlatformAboutGlobex', 'globex-a9b8c'],
  ])
})
