/**
 * Is `.env` still pointing local dev at the cluster kubectl is pointing at?
 *
 * Local dev has no backend of its own: the BFF on :5099 talks to a real Adhar
 * cluster — the apiserver, and every tool behind it — using the `.env` that
 * `dev:env` wrote. That file goes stale without anyone noticing:
 *
 *   • the kubectl context was switched, or the cluster was rebuilt on a new
 *     address — `.env` still names the old apiserver;
 *   • the ServiceAccount token expired (24h by default);
 *   • the tunnel ports moved in a newer checkout.
 *
 * Each of those used to look like a broken tool ("Argo CD is not reachable",
 * "Can't reach the cluster") rather than a stale file. `dev.ts` runs this
 * before starting anything and prints what is wrong and the one command that
 * fixes it. Pure functions here; the kubectl call lives in `dev.ts`.
 */
import { PORT_BASE } from './dev-cluster.ts'

export interface EnvFacts {
  /** kubectl context named in the header comment `dev:env` writes. */
  context: string | null
  apiServer: string | null
  /** Epoch ms the ServiceAccount token expires, when it is a readable JWT. */
  tokenExpMs: number | null
  /** Local ports the tunnelled tool URLs point at. */
  tunnelPorts: number[]
}

export interface KubeFacts {
  context: string | null
  apiServer: string | null
}

export interface Finding {
  level: 'error' | 'warn'
  message: string
}

/** Decode a JWT's `exp` to epoch ms. The token itself is never returned or logged. */
function jwtExpMs(token: string): number | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    b64 += '='.repeat((4 - (b64.length % 4)) % 4)
    const exp = (JSON.parse(atob(b64)) as { exp?: unknown }).exp
    return typeof exp === 'number' ? exp * 1000 : null
  } catch {
    return null
  }
}

export function readEnvFacts(text: string): EnvFacts {
  const get = (name: string) => text.match(new RegExp(`^${name}=(.*)$`, 'm'))?.[1]?.trim() || null
  const token = get('K8S_SA_TOKEN')
  const tunnelPorts: number[] = []
  for (const m of text.matchAll(/^[A-Z0-9_]+_URL=https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)/gm)) {
    tunnelPorts.push(Number(m[1]))
  }
  return {
    context: text.match(/from kubectl context "([^"]+)"/)?.[1] ?? null,
    apiServer: get('K8S_API_URL'),
    tokenExpMs: token ? jwtExpMs(token) : null,
    tunnelPorts,
  }
}

const sameServer = (a: string, b: string) => a.replace(/\/+$/, '').toLowerCase() === b.replace(/\/+$/, '').toLowerCase()

/** What is wrong with `.env`, most serious first. Empty means good to go. */
export function preflight(env: EnvFacts | null, kube: KubeFacts, now = Date.now()): Finding[] {
  const out: Finding[] = []
  if (!env) {
    out.push({ level: 'error', message: 'No .env — the console has no cluster or tools to talk to.' })
    return out
  }
  if (!env.apiServer) {
    out.push({ level: 'error', message: '.env has no K8S_API_URL — it was not written by dev:env.' })
    return out
  }
  if (kube.apiServer && !sameServer(env.apiServer, kube.apiServer)) {
    out.push({
      level: 'error',
      message:
        `.env points at ${env.apiServer}${env.context ? ` (context "${env.context}")` : ''}, but kubectl` +
        `${kube.context ? ` context "${kube.context}"` : ''} is ${kube.apiServer}. The tunnels follow kubectl, so the two halves of the console would talk to different clusters.`,
    })
  }
  if (env.tokenExpMs !== null) {
    const left = env.tokenExpMs - now
    if (left <= 0) out.push({ level: 'error', message: 'The cluster token in .env has expired — every cluster read will answer 401.' })
    else if (left < 60 * 60_000) out.push({ level: 'warn', message: `The cluster token in .env expires in ${Math.max(1, Math.round(left / 60_000))} min.` })
  }
  if (env.tunnelPorts.some((p) => p < PORT_BASE)) {
    out.push({
      level: 'error',
      message: `.env sends tunnelled tools to ports below ${PORT_BASE}, where this checkout no longer opens tunnels (Argo CD, Prometheus and the rest would be unreachable).`,
    })
  }
  return out
}
