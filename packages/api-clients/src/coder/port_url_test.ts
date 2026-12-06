import { assertEquals } from 'jsr:@std/assert'
import { devServerPorts, portUrl } from './index.ts'

// A dev server opens on Coder's subdomain app for its port — its own origin,
// where absolute asset paths and the HMR websocket resolve. Reproduced on the
// GCP cluster (2026-12-07): the path proxy `…/apps/code-server/proxy/5173/`
// answered `connect ECONNREFUSED 0.0.0.0:5173` for Vite on [::1], and with an
// IPv4 bind Vite refused the coder host and /@vite/client landed on Coder.

const ws = { owner_name: 'tapasjena', name: 'reactapp' }

Deno.test('portUrl is the subdomain app under the wildcard host, on the dashboard scheme', () => {
  assertEquals(
    portUrl('*.coder.cloud.adhar.io', 'https://coder.cloud.adhar.io', ws, 'main', 5173),
    'https://5173--main--reactapp--tapasjena.coder.cloud.adhar.io/',
  )
  // A non-standard port on the access URL is carried by Coder's app host.
  assertEquals(
    portUrl('*.coder.adhar.localtest.me:8443', 'https://coder.adhar.localtest.me:8443', ws, 'main', 3000),
    'https://3000--main--reactapp--tapasjena.coder.adhar.localtest.me:8443/',
  )
  assertEquals(portUrl('*.coder.x.test', 'http://coder.x.test', { owner_name: 'Me', name: 'WS' }, 'Main', 8080), 'http://8080--main--ws--me.coder.x.test/')
})

Deno.test('portUrl offers nothing rather than the broken path proxy when Coder has no wildcard', () => {
  assertEquals(portUrl('', 'https://coder.cloud.adhar.io', ws, 'main', 5173), undefined)
  assertEquals(portUrl('coder.cloud.adhar.io', 'https://coder.cloud.adhar.io', ws, 'main', 5173), undefined)
  assertEquals(portUrl('*.coder.x.test', 'https://coder.x.test', ws, 'main', 0), undefined)
  assertEquals(portUrl('*.coder.x.test', 'https://coder.x.test', ws, 'main', 70000), undefined)
})

Deno.test('devServerPorts drops the workspace apps’ own ports and system ports', () => {
  const ports = [
    { port: 13337, process_name: 'node' },
    { port: 5173, process_name: 'node' },
    { port: 22, process_name: 'sshd' },
    { port: 8080, process_name: 'java' },
    { port: 5173, process_name: 'node' },
  ]
  const apps = [
    { slug: 'code-server', url: 'http://localhost:13337?folder=/home/coder/reactapp' },
    { slug: 'vscode-desktop', external: true, url: 'vscode://coder.coder-remote/open?x=1:8080' },
  ]
  assertEquals(devServerPorts(ports, apps).map((p) => p.port), [5173, 8080])
  assertEquals(devServerPorts([]), [])
})
