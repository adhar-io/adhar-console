import { env } from '@adhar/utils'
import { getRequestContext, getRequestUser, unauthorized } from './request-user.ts'
import { getTool } from './tool-registry.ts'
import { giteaConn, giteaFetcher } from './gitea-auth.ts'
import { apiServerFetch, resolveIdentity } from './k8s/gateway.ts'
import { requirePermission } from './k8s/access.ts'
import { CONSOLE_PERMISSIONS } from '@adhar/auth/server'
import { defaultImage, generateGoldenPathFiles, isGoldenPathFamily } from './golden-paths.ts'
import type { GoldenPathFamily } from './golden-paths.ts'
import { parseYaml } from './yaml-lite.ts'
import { inferFamily, isDurableWorkerTemplate, templateFamilyOf, templatesLocation } from './templates.ts'
import { computeValues, renderContent, renderPath, skeletonDir } from './template-render.ts'
import { platformDomain, toolPublicUrl, toPublicToolUrl } from './domain.ts'
import { platformRouteHost, routeHostnames, SCAFFOLD_ENVIRONMENT } from './scaffold-hosts.ts'
import { tenantImage, tenantRegistry } from './scaffold-image.ts'
import { apiSpecRegistrations, decodeScaffoldedFile, registerApiSpecs } from './design-api-specs.ts'
import { openStore } from './workspace/store.ts'
import {
  applicationManifest,
  applyApplication,
  dashboardTypeOf,
  type DashboardType,
  type Workload,
} from './control-plane.ts'
import { clusterScaffoldScopeDeps, type ScaffoldScopeDeps, scaffoldScope } from './tenancy/scaffold-scope.ts'
import { isPlatformAdmin } from './tenancy/org-access.ts'

/**
 * Component scaffolder — the real GitOps engine behind Catalog → Create.
 *
 * `POST /api/scaffold` runs as the signed-in user and performs, in order:
 *   1. create an empty Gitea repo in the org,
 *   2. render the chosen Backstage template's `skeleton/` tree with the user's
 *      parameter values (`${{ values.x }}` + `{% if %}` nunjucks-lite) and
 *      commit every rendered file (the skeleton ships its own catalog-info.yaml
 *      + deploy/); golden-path / plain templates fall back to the generated
 *      starter set,
 *   3. report the build — `app-ci` (Tekton) runs from the push webhook — and
 *   4. create the `Application` XR so the control plane wires GitOps + Kargo.
 *
 * Nothing is simulated: each step hits a real backend and its outcome is
 * reported back so the wizard can show true progress + links. Gitea calls use
 * the fixed durable auth (Basic `GITEA_USERNAME`/`GITEA_PASSWORD`, else a PAT —
 * see gitea-auth.ts); the Application XR is created with the
 * USER's cluster token (their RBAC), consistent with the impersonation model.
 *
 * See docs/guides/authoring-templates.md + component-registration.md.
 */

interface ScaffoldRequest {
  templateId?: string
  name?: string
  title?: string
  description?: string
  owner?: string
  system?: string
  domain?: string
  lifecycle?: string
  type?: string
  tags?: string[]
  scaffold?: {
    /** Backstage templates repo, "owner/repo" (default adhar/adhar-templates). */
    templatesRepo?: string
    /** Path within that repo, e.g. templates/go-web-service. */
    templatePath?: string
    /** Legacy Gitea template-repo generate source (kept for back-compat). */
    sourceRepo?: string
    gitops?: boolean
    manifestPath?: string
    catalogInfoPath?: string
    /** Golden-path family — commit a full generated starter set. */
    goldenPath?: GoldenPathFamily | string
  }
  params?: Record<string, unknown>
}

interface StepResult {
  name: string
  ok: boolean
  detail?: string
}

interface TreeEntry {
  path?: string
  type?: string
}

const NAME_RE = /^[a-z][a-z0-9-]{1,61}[a-z0-9]$/

const BINARY_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'ico', 'webp', 'bmp', 'svg',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'pdf', 'zip', 'gz', 'tar', 'jar', 'class', 'wasm', 'mp4', 'mp3',
])

function extOf(path: string): string {
  const i = path.lastIndexOf('.')
  return i >= 0 ? path.slice(i + 1).toLowerCase() : ''
}

/** UTF-8 safe base64 (Gitea contents API expects base64-encoded file bodies). */
function toBase64(s: string): string {
  return bytesToBase64(new TextEncoder().encode(s))
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

function withCookie(res: Response, cookie?: string): Response {
  if (cookie) res.headers.append('set-cookie', cookie)
  return res
}

/** Notified as each real step finishes, so progress can be streamed live. */
type OnStep = (s: StepResult) => void

/**
 * `POST /api/scaffold`.
 *
 * Two response shapes from one implementation:
 *
 *   • **JSON** (default) — the original contract: one object with every step's
 *     outcome, returned when the whole run is over.
 *   • **SSE** (`Accept: text/event-stream`, or `?stream=1`) — the same run, with
 *     each step published the moment it actually completes.
 *
 * The stream exists because the work is genuinely sequential and genuinely
 * takes time: create the repository, render and commit a skeleton file by file,
 * create the Application XR. Buffering all of that
 * into one response meant the wizard sat at zero and then jumped to done, which
 * read as "nothing happened" for the several seconds it was working hardest.
 * Nothing here is simulated — an event is emitted when a real backend call has
 * returned, so a slow step looks slow and a fast one looks fast.
 */
/** What the scaffolder asks before it writes; replaced in tests. */
export interface ScaffoldDeps {
  /** The caller's organisation (the console's validated answer for this request). */
  organisation: (req: Request) => Promise<string | null>
  requirePermission: (req: Request) => Promise<Response | null>
  scope: ScaffoldScopeDeps
  applyApplication: typeof applyApplication
}

const defaultScaffoldDeps: ScaffoldDeps = {
  organisation: async (req) => (await getRequestContext(req))?.org?.slug ?? null,
  requirePermission: (req) => requirePermission(req, CONSOLE_PERMISSIONS.applicationsCreate),
  scope: clusterScaffoldScopeDeps,
  applyApplication: (m) => applyApplication(m),
}

export async function handleScaffold(req: Request, deps: ScaffoldDeps = defaultScaffoldDeps): Promise<Response> {
  const wantsStream = req.headers.get('accept')?.includes('text/event-stream') ||
    new URL(req.url).searchParams.get('stream') === '1'
  if (!wantsStream) return scaffold(req, () => {}, undefined, deps)

  // Resolve the session once, out here, so the streaming response can carry a
  // rotated cookie in its headers — they are sent before the body starts, and
  // the inner run cannot add one afterwards.
  const auth = await getRequestUser(req)
  if (!auth) return unauthorized()

  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false
      const send = (event: unknown) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
        } catch {
          closed = true
        }
      }

      void (async () => {
        send({ type: 'start', at: Date.now() })
        try {
          const res = await scaffold(req, (s) => send({ type: 'step', step: s, at: Date.now() }), auth, deps)
          const payload = await res.json().catch(() => ({}))
          send({ type: 'result', status: res.status, ok: res.ok, payload })
        } catch (e) {
          send({
            type: 'result',
            status: 500,
            ok: false,
            payload: { error: 'scaffold_failed', detail: e instanceof Error ? e.message : String(e) },
          })
        } finally {
          closed = true
          try {
            controller.close()
          } catch {
            // client went away first
          }
        }
      })()
    },
  })

  const res = new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      // Proxies that buffer would defeat the point of streaming at all.
      'x-accel-buffering': 'no',
    },
  })
  return withCookie(res, auth.refreshedCookie)
}

async function scaffold(
  req: Request,
  onStep: OnStep,
  preAuth: Awaited<ReturnType<typeof getRequestUser>> | undefined,
  deps: ScaffoldDeps,
): Promise<Response> {
  if (req.method.toUpperCase() !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 })
  }
  const auth = preAuth ?? (await getRequestUser(req))
  if (!auth) return unauthorized()
  // The repository is created and committed with the console's Gitea
  // credentials, so creating an application is RBAC
  // `create applications.console.adhar.io` (every signed-in user by default).
  const denied = await deps.requirePermission(req)
  if (denied) return denied

  let body: ScaffoldRequest
  try {
    body = (await req.json()) as ScaffoldRequest
  } catch {
    return Response.json({ error: 'invalid_json' }, { status: 400 })
  }

  const name = String(body.name ?? '').trim().toLowerCase()
  if (!NAME_RE.test(name)) {
    return withCookie(
      Response.json({ error: 'invalid_name', detail: 'lowercase kebab-case, 3–63 chars' }, { status: 400 }),
      auth.refreshedCookie,
    )
  }

  const gitea = getTool('gitea')
  if (!gitea?.baseUrl) {
    return withCookie(Response.json({ error: 'gitea_not_configured' }, { status: 503 }), auth.refreshedCookie)
  }
  const conn = giteaConn()
  if (!conn) {
    return withCookie(
      Response.json(
        { error: 'gitea_auth_missing', detail: 'set GITEA_USERNAME/GITEA_PASSWORD or GITEA_TOKEN' },
        { status: 503 },
      ),
      auth.refreshedCookie,
    )
  }
  const gitea_api = giteaFetcher(conn)

  const sc = body.scaffold ?? {}
  const catalogInfoPath = sc.catalogInfoPath || 'catalog-info.yaml'
  const manifestPath = sc.manifestPath || 'deploy'
  const steps: StepResult[] = []
  /** Record a finished step and publish it immediately to any listener. */
  const step = (s: StepResult) => {
    steps.push(s)
    onStep(s)
  }

  // A GOLDEN PATH IS NOT A BACKSTAGE SKELETON, and deciding that first matters.
  //
  // `templatePath` used to default to `templates/${templateId}` for ANY
  // templateId, which made `isBackstage` true for the golden paths too (their
  // catalog ids are `golden-microservice`, `golden-frontend`, ...). Two things
  // then went wrong at once, and the response still said `ok: true`:
  //
  //   * the Backstage render 404'd — there is no `templates/golden-microservice`
  //     in the Gitea templates repo, because golden paths are GENERATED, not
  //     stored; and
  //   * `goldenPath` below is gated on `!isBackstage`, so the generator was
  //     skipped as well.
  //
  // The scaffolded repo therefore contained nothing but catalog-info.yaml, while
  // an Argo CD Application was still created pointing at a `deploy/` that did
  // not exist — leaving it stuck at sync status `Unknown`. "Scaffold to running"
  // could not work for any golden path.
  //
  // So: a declared golden-path family wins, unless the caller explicitly names a
  // Backstage source (`templatePath` / `templatesRepo`), in which case they have
  // asked for a skeleton render and get one.
  const location = templatesLocation()
  const templatesRepo = sc.templatesRepo || `${location.org}/${location.repo}`
  const { templatePath, isBackstage, goldenPath } = resolveTemplateSource({
    templateId: body.templateId,
    templatePath: sc.templatePath,
    templatesRepo,
    explicitTemplatesRepo: Boolean(sc.templatesRepo),
    goldenPath: sc.goldenPath,
    templatesPath: location.path,
  })

  /* ── 0. where this caller may write (tenancy/scaffold-scope.ts) ── */
  // Decided before anything is created: a refusal leaves no repository behind.
  const scope = await scaffoldScope({
    staff: isPlatformAdmin(auth.user.groups ?? []),
    org: await deps.organisation(req),
    requestedProject: typeof body.params?.project === 'string' ? body.params.project : undefined,
    owner: body.owner,
    gitops: Boolean(sc.gitops),
    appName: name,
    installGiteaOrg: env('GITEA_ORG') ?? 'adhar',
    templatesRepo: sc.templatesRepo,
    platformTemplatesRepo: `${location.org}/${location.repo}`,
  }, deps.scope)
  if (!scope.ok) {
    return withCookie(Response.json({ error: scope.error, detail: scope.detail, steps }, { status: scope.status }), auth.refreshedCookie)
  }
  // Where the repository goes: the project's own Gitea organisation when it has
  // one (since 2026-12-31), else the caller's organisation's — the ones its
  // AppProject admits.
  const org = scope.giteaOrg
  // The organisation whose Harbor project app-ci publishes the image to.
  const imageOrg = scope.imageOrg

  /* ── 1. create the (empty) repo ── */
  let repoRes: Response
  try {
    repoRes = await gitea_api(`/orgs/${encodeURIComponent(org)}/repos`, {
      method: 'POST',
      body: JSON.stringify({
        name,
        description: body.description ?? '',
        private: false,
        auto_init: false,
        default_branch: 'main',
      }),
    })
  } catch (e) {
    return withCookie(
      Response.json({ error: 'gitea_unreachable', detail: e instanceof Error ? e.message : '', steps }, { status: 502 }),
      auth.refreshedCookie,
    )
  }

  if (!repoRes.ok) {
    const detail = (await repoRes.text().catch(() => '')).slice(0, 300)
    step({ name: 'create-repo', ok: false, detail })
    const code = repoRes.status === 409 ? 409 : 502
    return withCookie(
      Response.json({ error: 'repo_create_failed', status: repoRes.status, detail, steps }, { status: code }),
      auth.refreshedCookie,
    )
  }
  const repo = (await repoRes.json().catch(() => ({}))) as { html_url?: string; clone_url?: string }
  // Gitea builds `html_url` / `clone_url` from the host of the request it
  // received, and the console reaches it over adhar-controlplane Service DNS — so both
  // come back as `http://gitea-http.<ns>.svc.cluster.local:3000/...`, which no
  // developer can clone and no browser can open. Everything below this line is
  // consumed outside the cluster (the response, the catalog annotation, the
  // Argo CD `repoURL`), so it all uses the public origin; the Application
  // composition addresses the platform's Gitea adhar-controlplane from it.
  //
  // Verified reachable from inside the cluster with valid TLS, so the GitOps
  // and build references stay correct too.
  const publicGitea = toolPublicUrl('gitea', 'GITEA_URL')
  const repoUrl = toPublicToolUrl(repo.html_url, 'gitea', 'GITEA_URL') ??
    `${publicGitea}/${org}/${name}`
  const cloneUrl = toPublicToolUrl(repo.clone_url, 'gitea', 'GITEA_URL') ??
    `${publicGitea}/${org}/${name}.git`
  step({ name: 'create-repo', ok: true, detail: repoUrl })

  const putFile = (filePath: string, base64Content: string, message: string) =>
    gitea_api(`/repos/${encodeURIComponent(org)}/${encodeURIComponent(name)}/contents/${filePath}`, {
      method: 'POST',
      body: JSON.stringify({ content: base64Content, message, branch: 'main' }),
    })

  // ONE commit for a set of files (Gitea's batch contents endpoint). The
  // scaffold used to commit file by file, so a 14-file skeleton was 14 commits —
  // and the repository's push webhook fired the app-ci pipeline 14 times in
  // parallel for a repository that was not even complete yet. A scaffold is one
  // change; it gets one commit and one pipeline run.
  const putFiles = (files: Array<{ path: string; base64: string }>, message: string) =>
    gitea_api(`/repos/${encodeURIComponent(org)}/${encodeURIComponent(name)}/contents`, {
      method: 'POST',
      body: JSON.stringify({
        branch: 'main',
        message,
        files: files.map((f) => ({ operation: 'create', path: f.path, content: f.base64 })),
      }),
    })

  // Track what the skeleton already wrote so later steps don't double-commit.
  const committedPaths = new Set<string>()

  // Which per-type Grafana dashboard the Application gets (read from the
  // template below, stamped on the XR at registration).
  let dashboardType: DashboardType | undefined
  // The template itself, once read: whether it scaffolds a Function is decided
  // from it (scaffoldWorkload), not from the wizard's copy.
  let templateDoc: unknown = null

  /* ── 2. render + commit the template skeleton ── */
  if (isBackstage) {
    const [tplOwner, tplRepo] = templatesRepo.split('/')
    const rawBase = `/repos/${encodeURIComponent(tplOwner)}/${encodeURIComponent(tplRepo)}/raw`
    let doc: ReturnType<typeof parseYaml> = null
    let entries: TreeEntry[] = []
    let skelPrefix = ''
    try {
      const tplRes = await gitea_api(`${rawBase}/${templatePath}/template.yaml`)
      if (!tplRes.ok) throw new Error(`template.yaml ${tplRes.status}`)
      doc = parseYaml(await tplRes.text())
      templateDoc = doc
      dashboardType = dashboardTypeOf(doc)
      const dir = skeletonDir(doc)
      skelPrefix = `${templatePath}/${dir}/`
      entries = (await templateTree(gitea_api, tplOwner, tplRepo)).filter((e) => e.type === 'blob' && e.path && e.path.startsWith(skelPrefix))
      step({ name: 'render-skeleton', ok: true, detail: `${templatePath} — ${entries.length} files` })
    } catch (e) {
      step({ name: 'render-skeleton', ok: false, detail: e instanceof Error ? e.message : String(e) })
    }

    if (entries.length) {
      // Build the render context from the template's fetch:template value map.
      const params: Record<string, unknown> = { ...(body.params ?? {}) }
      if (params.name == null) params.name = name
      if (params.description == null) params.description = body.description ?? ''
      if (params.owner == null && body.owner) params.owner = body.owner
      // The console creates the repo itself, so synthesise the RepoUrlPicker value.
      if (params.repoUrl == null) params.repoUrl = `${publicGitea}?owner=${org}&repo=${name}`
      const values = computeValues(doc, params)
      // Pin repo identity to the repo we actually created (not the picker guess).
      values.gitOwner = org
      values.repoName = name
      // Pin the public hostname to THIS platform's domain.
      //
      // The templates carry `${{ parameters.name }}.adhar.localtest.me` as their
      // hostname, which is the local-development domain. On any real install that
      // produced an HTTPRoute for a hostname the cluster does not serve, so a
      // freshly scaffolded service came with a URL that could never resolve —
      // reported as "wrong url for newly created service".
      //
      // A template cannot know the domain and should not try: the scaffolder is
      // the only party that does, which is the same reason gitOwner/repoName are
      // pinned here rather than trusted from the picker. The port is stripped
      // because a Gateway API hostname must not carry one (a laptop install
      // publishes on :8443 and the route would never match).
      //
      // The ENVIRONMENT is part of the hostname — <name>.<env>.<base> — the
      // same shape the CLI scaffolder produces (cmd/apps/scaffold.go), so a
      // Console-scaffolded repo and a CLI-scaffolded one are identical. The
      // template's `customHostnames` parameter adds any extra hostnames on
      // top; the platform route always stays first (see scaffold-hosts.ts).
      const domain = platformDomain()
      if (domain?.host) {
        const bare = domain.host.replace(/:\d+$/, '')
        values.platformBaseDomain = bare
        values.environment = SCAFFOLD_ENVIRONMENT
        values.hostname = platformRouteHost(name, SCAFFOLD_ENVIRONMENT, bare)
      }
      // Every hostname the HTTPRoute serves, as JSON — one list per environment,
      // substituted by the dev/test/prod overlays as YAML flow sequences. The
      // platform route is <name>.<env>.<domain>; custom hostnames are a
      // production concern and are appended to prod only.
      const bareDomain = domain?.host ? domain.host.replace(/:\d+$/, '') : undefined
      const hostFor = (envName: string) =>
        bareDomain ? platformRouteHost(name, envName, bareDomain) : String(values.hostname ?? name).replace(/^([^.]+)\.dev\./, `$1.${envName}.`)
      values.hostnamesJson = JSON.stringify(routeHostnames(hostFor('dev'), undefined))
      values.devHostnamesJson = values.hostnamesJson
      values.testHostnamesJson = JSON.stringify(routeHostnames(hostFor('test'), undefined))
      values.prodHostnamesJson = JSON.stringify(routeHostnames(hostFor('prod'), params.customHostnames))

      // Render everything first; a file that fails to render is reported and
      // the rest still land, in one commit.
      const rendered: Array<{ path: string; base64: string }> = []
      let failed = 0
      let firstError: string | undefined
      for (const entry of entries) {
        const rel = entry.path!.slice(skelPrefix.length)
        const outPath = renderPath(rel, values)
        try {
          const fileRes = await gitea_api(`${rawBase}/${entry.path}`)
          if (!fileRes.ok) throw new Error(`fetch ${fileRes.status}`)
          const buf = new Uint8Array(await fileRes.arrayBuffer())
          const isBinary = BINARY_EXT.has(extOf(rel))
          const content = isBinary
            ? bytesToBase64(buf)
            : toBase64(tenantImage(renderContent(new TextDecoder().decode(buf), values), imageOrg, name, env('GITEA_ORG') ?? 'adhar'))
          rendered.push({ path: outPath, base64: content })
        } catch (e) {
          failed++
          if (!firstError) firstError = `${outPath}: ${e instanceof Error ? e.message : String(e)}`
        }
      }
      let committed = 0
      if (rendered.length > 0) {
        const put = await putFiles(rendered, `feat: scaffold ${templatePath} skeleton (adhar)`)
        if (put.ok) {
          committed = rendered.length
          for (const f of rendered) committedPaths.add(f.path)
        } else {
          failed += rendered.length
          if (!firstError) firstError = `gitea ${put.status} ${(await put.text().catch(() => '')).slice(0, 160)}`
        }
      }
      step({
        name: 'commit-files',
        ok: failed === 0,
        detail: failed === 0
          ? `${committed} files committed to main in one commit`
          : `${committed} committed, ${failed} failed — ${firstError ?? ''}`,
      })

      /* ── 2a. the API contract the skeleton declares → Design → API & Schemas ── */
      // From the files just rendered, not a second read of Gitea: every
      // `kind: API` in catalog-info.yaml whose `$text` definition was committed
      // becomes a spec in the Design library, linked to the catalog entity and
      // the repository file. A template without an API entity registers nothing
      // and shows no step.
      if (committed > 0) {
        const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
        const specs = apiSpecRegistrations(
          rendered.filter((f) => !BINARY_EXT.has(extOf(f.path))).map((f) => decodeScaffoldedFile(f.path, f.base64)),
          {
            catalogInfoPath,
            repo: name,
            branch: 'main',
            source: `scaffold:${templatePath}`,
            project: text(params.project),
            team: text(params.team),
            by: auth.user.name,
            now: new Date().toISOString(),
          },
        )
        if (specs.length) {
          try {
            const store = await openStore(auth.activeTenant)
            if (!store) throw new Error('the console database is not available')
            const { created, existing } = await registerApiSpecs(store, specs, auth.user.id)
            step({
              name: 'api-spec',
              ok: true,
              detail: `Design → API & Schemas: ${created.map((r) => r.name).join(', ') || 'nothing new'}` +
                (existing.length ? ` (${existing.map((r) => r.name).join(', ')} already there, left as is)` : ''),
            })
          } catch (e) {
            step({ name: 'api-spec', ok: false, detail: `Design → API & Schemas: ${e instanceof Error ? e.message : String(e)}` })
          }
        }
      }

      /* ── 2a. the template's performance test ── */
      // Nothing to register: the Performance Center reads tests straight from
      // each application repo's perf/ folder, so the files just committed ARE
      // the test (named <name>-load). Reported so the wizard says it exists.
      const perfFile = committedPerfTest(committedPaths)
      if (perfFile) {
        step({
          name: 'performance-test',
          ok: true,
          detail: `Performance Center test ${name}-load (${perfFile}) — targets app=${name}; its verdicts count on the scorecard`,
        })
      }
    }
  }

  /* ── 2b. catalog-info.yaml ── */
  // The Backstage skeleton ships its own; only commit a generated descriptor
  // when the template didn't provide one.
  if (committedPaths.has(catalogInfoPath)) {
    step({ name: 'catalog-info', ok: true, detail: `${catalogInfoPath} (from template skeleton)` })
  } else {
    const catalogInfo = buildCatalogInfo({ ...body, name, repoUrl, gitops: Boolean(sc.gitops) })
    try {
      const r = await putFile(catalogInfoPath, toBase64(catalogInfo), `chore: add ${catalogInfoPath} (adhar scaffolder)`)
      step({ name: 'catalog-info', ok: r.ok, detail: r.ok ? catalogInfoPath : (await r.text().catch(() => '')).slice(0, 200) })
      if (r.ok) committedPaths.add(catalogInfoPath)
    } catch (e) {
      step({ name: 'catalog-info', ok: false, detail: e instanceof Error ? e.message : '' })
    }
  }

  /* ── 2c. golden path: commit the full generated starter set ── */
  // Only for non-Backstage templates; a Backstage skeleton already populated the
  // repo (Dockerfile-less buildpacks + deploy/ + observability).
  if (goldenPath) {
    const p = body.params ?? {}
    const files = generateGoldenPathFiles(goldenPath, {
      name,
      description: body.description,
      owner: body.owner,
      port: Number(p.port) || undefined,
      language: typeof p.language === 'string' ? p.language : undefined,
      // Derived from the SAME registry env app-ci publishes to, so the manifest
      // and the build target cannot drift. They did: the generator hard-coded
      // registry.adhar.local (which exists nowhere) with a `:latest` tag, and the
      // platform's supply-chain policies denied the Deployment at admission —
      // `restrict-image-registries-enforce` + `disallow-latest-tag-enforce` — so
      // the scaffold produced a repo, a build and an Argo CD Application, and
      // then no workload.
      image: defaultImage(name, tenantRegistry(imageOrg, env('GITEA_ORG') ?? 'adhar') ?? env('KPACK_REGISTRY'), env('SCAFFOLD_IMAGE_TAG') ?? '0.1.0'),
    })
    const batch = files
      .filter((file) => !(committedPaths.has(file.path) || file.path === catalogInfoPath || file.path === 'catalog-info.yaml'))
      .map((file) => ({ path: file.path, base64: toBase64(file.content) }))
    if (batch.length > 0) {
      try {
        const r = await putFiles(batch, `feat: add ${goldenPath} golden-path starter (adhar scaffolder)`)
        step({
          name: 'commit-files',
          ok: r.ok,
          detail: r.ok
            ? `${batch.length} files committed to main in one commit`
            : `gitea ${r.status}: ${(await r.text().catch(() => '')).slice(0, 160)}`,
        })
        if (r.ok) for (const f of batch) committedPaths.add(f.path)
      } catch (e) {
        step({ name: 'commit-files', ok: false, detail: e instanceof Error ? e.message : '' })
      }
    }
  }

  /* ── 2d. Build: the paved-road CI, triggered by the push ── */
  // The build is `app-ci` (Tekton, adhar-supply-chain): the Gitea push webhook
  // starts it for the commit above, and it builds with buildpacks, scans, signs
  // and publishes to Harbor. Nothing is created here on purpose. This step used
  // to ALSO create a kpack `Image` watching the repo, which was a second build
  // of every commit — unsigned, so Kyverno flagged every pod it produced — and,
  // once Kargo promoted by digest, an endless loop: the promotion commit
  // rebuilt, the rebuild was new freight, the freight was promoted (2026-10-17).
  // `[skip ci]` stops Tekton; nothing stops a kpack Image.
  step({
    name: 'build-image',
    ok: true,
    detail: 'app-ci builds, scans and signs the image on push (Tekton, adhar-supply-chain)',
  })

  /* ── 3. GitOps: deploy starter + Argo CD Application (as the user) ── */
  let appName: string | undefined
  let workload: Workload | undefined
  if (sc.gitops) {
    // Seed an empty Kustomization stub only when nothing actually filled deploy/.
    //
    // This used to read `isBackstage || goldenPath || <committed>` — i.e. it
    // trusted INTENT. When a skeleton render or golden-path commit failed, the
    // first two were still true, so no stub was written either, and the Argo CD
    // Application below was created pointing at a path that did not exist. It
    // then sat at sync status `Unknown` forever with no error anywhere.
    // Ask what was committed instead; a valid-but-empty Kustomization is a far
    // better failure mode than a dangling source.
    const haveDeploy = [...committedPaths].some((p) => p.startsWith(`${manifestPath}/`))
    if (!haveDeploy) {
      try {
        await putFile(
          `${manifestPath}/kustomization.yaml`,
          toBase64('apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources: []\n'),
          'chore: add deploy starter (adhar scaffolder)',
        )
      } catch {
        /* non-fatal */
      }
    }
    // Register the deployable with the control plane. An `Application` XR in
    // the project composes everything the paved road needs — one Argo CD
    // Application per environment (deploy/envs/<env> into the project's
    // dev/test/prod namespaces), a Kargo Warehouse on the image repository and
    // the chained Stages with Prometheus verification (dev and test promote on
    // their own, prod waits for a Release). Until 2026-10-16 this step POSTed a
    // raw Argo CD Application with destination `default` whose manifests named
    // `adhar-system`, so every team's service landed in the platform namespace
    // with no promotion chain at all.
    // The wizard's values: `params` only exists inside the skeleton branch above,
    // and referencing it here threw "params is not defined" AFTER the repository
    // was created, so no scaffolded app ever got its Application (2026-10-18).
    // Checked above: a project the caller's organisation owns (scaffold-scope.ts).
    const project = scope.project
    // A frontend / fullstack template's app is `type: web`, a function
    // template's `type: function` + adhar.io/workload (applicationTypeOf).
    workload = scaffoldWorkload(templateDoc, body)
    const outcome = await deps.applyApplication(applicationManifest({ name, project, repoUrl: cloneUrl, workload, path: manifestPath, dashboardType }))
    appName = outcome.ok ? name : undefined
    step({
      name: 'gitops-app',
      ok: outcome.ok,
      detail: outcome.ok
        ? workload === 'function'
          ? `Application ${name} (function) in project ${project}: a Function in each environment from ${manifestPath}/envs/<env>, scale-to-zero; dev → test promote automatically, prod on release`
          : workload === 'batch'
          ? `Application ${name} (batch) in project ${project}: a BatchJob in each environment from ${manifestPath}/envs/<env>; dev → test promote automatically, prod on release`
          : workload === 'durable-worker'
          ? `Application ${name} (durable worker) in project ${project}: a Temporal worker and its DurableWorker in each environment from ${manifestPath}/envs/<env>; dev → test promote automatically, prod on release`
          : `Application ${name} in project ${project}: dev → test promote automatically, prod on release`
        : `Application ${name}: ${outcome.detail ?? 'control plane refused the write'}`,
    })
  }

  return withCookie(
    Response.json({
      ok: true,
      name,
      repo: `${org}/${name}`,
      repoUrl,
      cloneUrl,
      catalogInfoPath,
      appName,
      ...(workload ? { workload } : {}),
      steps,
    }),
    auth.refreshedCookie,
  )
}

/* ─────────────── the templates repository's tree ─────────────── */

/**
 * Bounds `templateTree`: a hundred of Gitea's thousand-entry pages is far past
 * any templates collection, and a server that never stops answering
 * `truncated` must not hold a scaffold forever.
 */
export const TEMPLATE_TREE_MAX_PAGES = 100

/**
 * Every entry of the templates repository's tree on `main`.
 *
 * Gitea answers a recursive tree listing in pages of at most its
 * `DEFAULT_GIT_TREES_PER_PAGE` (1000): a larger `per_page` is capped and each
 * page but the last says `truncated`. This used to read the first page only,
 * so once the collection passed 1000 entries every template whose files fell
 * past the page was rendered WITHOUT them — and the scaffold reported success.
 * `transaction-service` (2026-11-12) came out of `springboot-web-service` with
 * 35 files and no `src/`: the mirror had 1142 entries, the skeleton's sources
 * were on page 2, and app-ci built an empty jar ("Unable to find main class").
 * The CLI's scaffolder had been fixed the same way a week earlier
 * (cmd/apps/scaffold.go templatesTree).
 *
 * Every page after the first is asked for by the tree SHA the first one
 * resolved, so a mirror sync landing between two pages cannot mix two
 * commits. A listing that ends short of the total it announced, or runs past
 * it (a server or proxy that ignores `page` answers page 1 every time), is an
 * error, not a template with missing or doubled files.
 */
export async function templateTree(
  api: (path: string) => Promise<Response>,
  owner: string,
  repo: string,
): Promise<TreeEntry[]> {
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/`
  let ref = 'main'
  let total = 0
  const entries: TreeEntry[] = []
  for (let page = 1;; page++) {
    if (page > TEMPLATE_TREE_MAX_PAGES) throw new Error(`the ${owner}/${repo} tree is still truncated after ${TEMPLATE_TREE_MAX_PAGES} pages`)
    const res = await api(`${base}${encodeURIComponent(ref)}?recursive=true&per_page=1000&page=${page}`)
    if (!res.ok) throw new Error(`git tree ${res.status} (page ${page})`)
    const tree = (await res.json().catch(() => ({}))) as { sha?: string; tree?: TreeEntry[]; truncated?: boolean; total_count?: number }
    if (page === 1 && tree.sha) ref = tree.sha
    if ((tree.total_count ?? 0) > total) total = tree.total_count!
    const got = tree.tree ?? []
    entries.push(...got)
    if (total > 0 && entries.length > total) {
      throw new Error(`the ${owner}/${repo} tree listing returned more than the ${total} entries it announced (is the page parameter ignored?)`)
    }
    // The empty page past the end stops a server that keeps saying `truncated` there too.
    if (!tree.truncated || got.length === 0) break
  }
  if (entries.length < total) throw new Error(`the ${owner}/${repo} tree lists ${total} entries but only ${entries.length} were returned`)
  return entries
}

/* ─────────────── what the scaffold deploys ─────────────── */

/**
 * The workload a scaffolded app deploys. A function template (tagged
 * `function`, or named `function-*`) becomes an Application of type
 * `function`, which the control plane deploys as a Function per environment;
 * a batch template (`isBatchTemplate`) becomes one of type `batch`, deployed as
 * a BatchJob per environment. A Temporal worker template
 * (`isDurableWorkerTemplate`: labelled `adhar.io/workload: durable-worker`)
 * becomes a `worker` labelled durable-worker (design 0029 §6.5): it deploys
 * like a service, and the control plane gives it the temporal-jvm dashboard
 * and the worker's delivery checks (§10.4).
 *
 * The template's own `template.yaml` decides. The wizard's copy of it (the
 * request's templateId + tags) is only consulted when the template could not
 * be read — before this, every function template was registered as a
 * `service` and nothing ever composed a Function for it (test-func, 2026-10-26).
 */
export function scaffoldWorkload(
  templateDoc: unknown,
  request: { templateId?: string; tags?: string[] } = {},
): Workload | undefined {
  const family = (templateDoc ? templateFamilyOf(templateDoc) : undefined) ??
    inferFamily(request.templateId ?? '', Array.isArray(request.tags) ? request.tags.map(String) : [])
  if (family === 'function' || family === 'batch') return family
  const meta = (templateDoc as { metadata?: { name?: unknown; labels?: Record<string, unknown> } } | null)?.metadata
  const worker = typeof meta?.name === 'string'
    ? isDurableWorkerTemplate(meta.name, meta.labels ?? {})
    : isDurableWorkerTemplate(request.templateId ?? '')
  return worker ? 'durable-worker' : undefined
}

/* ─────────────── the template's performance test ─────────────── */

/**
 * The scripts a template's Performance Center test may ship, the one the
 * Performance Center runs first: `perf/load.ts` (the TypeScript templates),
 * then `perf/load.js` (templates from before them). The same order as the
 * Performance Center's own discovery (modules/develop perf-location.ts), which
 * this server module cannot import.
 */
export const PERF_TEST_SCRIPTS = ['perf/load.ts', 'perf/load.js'] as const
export const PERF_TEST_CONFIG = 'perf/test.json'

/**
 * The template's performance test in what a scaffold committed: the script
 * the test runs, `perf/test.json` when the template shipped only the config,
 * or null when it shipped neither. Anything non-null is a test the
 * Performance Center lists as `<name>-load` — so the wizard reports it.
 */
export function committedPerfTest(paths: ReadonlySet<string>): string | null {
  for (const script of PERF_TEST_SCRIPTS) if (paths.has(script)) return script
  return paths.has(PERF_TEST_CONFIG) ? PERF_TEST_CONFIG : null
}

/* ─────────────── template source resolution ─────────────── */

/**
 * Decide whether a scaffold renders a stored Backstage skeleton or GENERATES a
 * golden-path starter — exactly one of the two, never neither.
 *
 * Pure and exported because getting it wrong is silent: the previous inline
 * version defaulted `templatePath` to `templates/${templateId}` for ANY
 * templateId, so a golden path (catalog ids `golden-microservice`, ...) was
 * treated as a Backstage skeleton. The render then 404'd (golden paths are
 * generated, not stored) AND the generator was skipped, because it was gated on
 * `!isBackstage`. The scaffolded repo got nothing but catalog-info.yaml while an
 * Argo CD Application was still created against a `deploy/` that did not exist,
 * and the response reported success.
 *
 * Precedence: an explicitly named Backstage source wins (the caller asked for a
 * skeleton); otherwise a valid golden-path family wins; otherwise a templateId
 * means a stored skeleton.
 */
export function resolveTemplateSource(o: {
  templateId?: string
  templatePath?: string
  templatesRepo: string
  explicitTemplatesRepo?: boolean
  goldenPath?: unknown
  /**
   * Directory the templates sit under in `templatesRepo`. Defaults to the
   * layout of the curated `adhar/adhar-templates` collection.
   */
  templatesPath?: string
}): { templatePath?: string; isBackstage: boolean; goldenPath?: GoldenPathFamily } {
  const family = isGoldenPathFamily(o.goldenPath) ? o.goldenPath : undefined
  const explicitBackstage = Boolean(o.templatePath || o.explicitTemplatesRepo)
  const generating = Boolean(family) && !explicitBackstage
  const base = (o.templatesPath ?? 'templates').replace(/^\/+|\/+$/g, '')
  const templatePath = o.templatePath ??
    (o.templateId && !generating ? (base ? `${base}/${o.templateId}` : o.templateId) : undefined)
  const isBackstage = Boolean(templatePath && o.templatesRepo.includes('/'))
  return { templatePath, isBackstage, goldenPath: isBackstage ? undefined : family }
}

/* ─────────────── descriptor builders ─────────────── */


function yamlList(items: string[]): string {
  return items.length ? `[${items.map((t) => JSON.stringify(t)).join(', ')}]` : '[]'
}

function buildCatalogInfo(
  b: ScaffoldRequest & { name: string; repoUrl: string; gitops: boolean },
): string {
  const kind = 'Component'
  const type = b.type || 'service'
  const lifecycle = b.lifecycle || 'experimental'
  const owner = b.owner || 'group:platform'
  const lines = [
    'apiVersion: backstage.io/v1alpha1',
    `kind: ${kind}`,
    'metadata:',
    `  name: ${b.name}`,
    ...(b.title ? [`  title: ${JSON.stringify(b.title)}`] : []),
    ...(b.description ? [`  description: ${JSON.stringify(b.description)}`] : []),
    '  annotations:',
    `    adhar.io/git-repo: ${b.repoUrl}`,
    ...(b.gitops ? [`    argocd/app-name: ${b.name}`] : []),
    `  tags: ${yamlList(b.tags ?? [])}`,
    'spec:',
    `  type: ${type}`,
    `  lifecycle: ${lifecycle}`,
    `  owner: ${owner}`,
    ...(b.system ? [`  system: ${b.system}`] : []),
    ...(b.domain ? [`  domain: ${b.domain}`] : []),
  ]
  return lines.join('\n') + '\n'
}

