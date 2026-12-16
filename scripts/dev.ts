#!/usr/bin/env -S deno run -A
/**
 * Spawn the host app + every federated remote in parallel.
 *
 * - Runs each `deno task dev` in its own subprocess.
 * - Prefixes every line of output with a colored process tag.
 * - Forwards Ctrl+C (SIGINT) and termination (SIGTERM) to every child.
 * - Exits with the first non-zero child exit code.
 * - Opens the cluster tunnels too when `.env` points tools at local ports.
 *
 * Usage:
 *   deno task dev           # from repo root
 *   pnpm dev                # same, via package.json
 *
 * Filter to a subset:
 *   deno task dev console develop platform
 */

import { PORT_BASE } from './dev-cluster.ts'
import { preflight, readEnvFacts } from './dev-preflight.ts'

interface Proc {
  name: string
  cwd: string
  port: number
  /** ANSI color (SGR code). */
  color: string
  /** Deno task to run in `cwd` (default `dev`). */
  task?: string
  /** Full command instead of `deno task <task>`. */
  cmd?: string[]
  /** Exiting does not take the other processes down. */
  optional?: boolean
}

const PROCS: Proc[] = [
  // The BFF: the Deno server serving /api/* (auth, k8s gateway, tool proxies,
  // document store) against the locally-running adhar cluster. The Vite host
  // (:5100) proxies /api/* here — this is what makes `pnpm dev` connect to the
  // real cluster by default. Reads ./.env for cluster endpoints + secrets.
  { name: 'bff      ', cwd: 'apps/console', port: 5099, color: '1;33', task: 'dev:server' },
  { name: 'console  ', cwd: 'apps/console', port: 5100, color: '1;36' },
  { name: 'define   ', cwd: 'modules/define', port: 5101, color: '34' },
  { name: 'design   ', cwd: 'modules/design', port: 5102, color: '35' },
  { name: 'develop  ', cwd: 'modules/develop', port: 5103, color: '32' },
  { name: 'deliver  ', cwd: 'modules/deliver', port: 5104, color: '33' },
  { name: 'discover ', cwd: 'modules/discover', port: 5105, color: '31' },
  { name: 'decide   ', cwd: 'modules/decide', port: 5106, color: '95' },
  { name: 'platform ', cwd: 'modules/platform', port: 5107, color: '96' },
  { name: 'workspace', cwd: 'modules/workspace', port: 5108, color: '94' },
  // The public launch site (coming-soon + maintenance). Independent of the
  // console and its remotes; `deno task launch:dev` starts just these two.
  { name: 'launch-api', cwd: 'apps/launch', port: 5199, color: '1;35', task: 'dev:server' },
  { name: 'launch   ', cwd: 'apps/launch', port: 5200, color: '1;32' },
]

/**
 * The port-forwards behind the `127.0.0.1:53xx` tool URLs `dev:env` writes.
 *
 * Started here because forgetting the separate `dev:tunnel` terminal is
 * invisible: the BFF gets "connection refused" and every Argo CD, Prometheus
 * or Kargo panel reports the tool as unreachable while the tool is healthy.
 * Optional — without a cluster the tunnel exits and the rest keeps running.
 */
const TUNNEL: Proc = {
  name: 'tunnel   ',
  cwd: '.',
  port: PORT_BASE,
  color: '90',
  cmd: ['deno', 'run', '-A', 'scripts/dev-tunnel.ts'],
  optional: true,
}

/** Does `.env` point any tool at a local tunnel port? */
function envWantsTunnel(): boolean {
  try {
    return /^[A-Z0-9_]+_URL=https?:\/\/(127\.0\.0\.1|localhost):\d+/m.test(Deno.readTextFileSync('.env'))
  } catch {
    return false
  }
}

/** The context and apiserver kubectl is pointing at right now. */
async function kubeFacts(): Promise<{ context: string | null; apiServer: string | null }> {
  const run = async (args: string[]) => {
    try {
      const { code, stdout } = await new Deno.Command('kubectl', { args, stdout: 'piped', stderr: 'null' }).output()
      return code === 0 ? new TextDecoder().decode(stdout).trim() || null : null
    } catch {
      return null
    }
  }
  return {
    context: await run(['config', 'current-context']),
    apiServer: await run(['config', 'view', '--minify', '-o', 'jsonpath={.clusters[0].cluster.server}']),
  }
}

/**
 * Say, before anything starts, whether `.env` still matches the cluster — a
 * stale one otherwise shows up later as tools that "are not reachable".
 */
async function reportBackend() {
  let text: string | null = null
  try {
    text = Deno.readTextFileSync('.env')
  } catch {
    // no .env
  }
  const env = text === null ? null : readEnvFacts(text)
  const kube = await kubeFacts()
  const findings = preflight(env, kube)
  if (findings.length === 0) {
    if (env?.apiServer) {
      console.log(`\x1b[32m✓\x1b[0m backend   ${env.apiServer}${env.context ? `  \x1b[2m(context "${env.context}")\x1b[0m` : ''}`)
      console.log(`\x1b[2m  Local dev acts on this cluster as the console's ServiceAccount — changes you make are real.\x1b[0m\n`)
    }
    return
  }
  for (const f of findings) {
    console.log(`${f.level === 'error' ? '\x1b[31m✗\x1b[0m' : '\x1b[33m!\x1b[0m'} backend   ${f.message}`)
  }
  console.log(`  Fix: \x1b[1mnpm run dev:env\x1b[0m (rewrites .env from the current kubectl context), or start with \x1b[1mnpm run dev:cloud\x1b[0m to do both.\n`)
}

const args = Deno.args.map((a) => a.trim()).filter(Boolean)
const selected = args.length === 0
  ? [...PROCS, ...(envWantsTunnel() ? [TUNNEL] : [])]
  : [...PROCS, TUNNEL].filter((p) => args.some((a) => p.name.trim() === a || p.cwd.endsWith(a)))

if (selected.length === 0) {
  console.error(`No processes matched: ${args.join(', ')}`)
  console.error(`Available: ${PROCS.map((p) => p.name.trim()).join(', ')}`)
  Deno.exit(1)
}

const children: { proc: Proc; child: Deno.ChildProcess }[] = []
let shuttingDown = false

function tag(p: Proc): string {
  return `\x1b[${p.color}m[${p.name}:${p.port}]\x1b[0m`
}

async function pipe(
  proc: Proc,
  stream: ReadableStream<Uint8Array>,
  sink: (line: string) => void,
) {
  // Cast: TextDecoderStream is typed for `BufferSource`, which TS 5.7 no
  // longer matches against a `Uint8Array` stream.
  const reader = stream.pipeThrough(new TextDecoderStream() as unknown as TransformStream<Uint8Array, string>).getReader()
  let buffer = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += value
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line.length > 0) sink(`${tag(proc)} ${line}`)
      }
    }
    if (buffer.length > 0) sink(`${tag(proc)} ${buffer}`)
  } catch {
    // Stream closed — process exiting.
  }
}

function spawn(proc: Proc) {
  const argv = proc.cmd ?? ['deno', 'task', proc.task ?? 'dev']
  const cmd = new Deno.Command(argv[0], {
    args: argv.slice(1),
    cwd: proc.cwd,
    stdout: 'piped',
    stderr: 'piped',
    env: { ...Deno.env.toObject(), FORCE_COLOR: '1' },
  })
  const child = cmd.spawn()
  children.push({ proc, child })

  pipe(proc, child.stdout, (line) => console.log(line))
  pipe(proc, child.stderr, (line) => console.error(line))

  child.status.then((status) => {
    if (shuttingDown) return
    console.log(
      `${tag(proc)} exited with code ${status.code}${status.success ? '' : ' ⚠'}`,
    )
    if (!status.success && !proc.optional) shutdown(status.code ?? 1)
  })
}

async function shutdown(code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  console.log('\n\x1b[90mShutting down…\x1b[0m')
  for (const { proc, child } of children) {
    try {
      child.kill('SIGTERM')
    } catch {
      // Already exited.
    }
    console.log(`${tag(proc)} \x1b[90msent SIGTERM\x1b[0m`)
  }
  // Grace period then exit; children with hanging deno vite processes will be
  // reaped by OS when this process dies anyway.
  setTimeout(() => Deno.exit(code), 2500)
}

Deno.addSignalListener('SIGINT', () => shutdown(0))
Deno.addSignalListener('SIGTERM', () => shutdown(0))

if (selected.some((p) => p.name.trim() === 'bff')) await reportBackend()

console.log(
  `\x1b[1mAdhar Console dev\x1b[0m · starting ${selected.length} process${
    selected.length === 1 ? '' : 'es'
  }`,
)
for (const p of selected) {
  console.log(`  ${tag(p)} ${p.cwd}`)
}
console.log('')

for (const p of selected) spawn(p)

// Keep the parent alive until a child crashes or the user hits Ctrl+C.
await new Promise<void>(() => {})
