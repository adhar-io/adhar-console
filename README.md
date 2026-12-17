<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./apps/console/public/branding/adhar-logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./apps/console/public/branding/adhar-logo.svg">
  <img alt="Adhar — Open Cloud-Native Foundation" src="./apps/console/public/branding/adhar-logo.svg" width="300">
</picture>

<h1>Adhar Console — Your entire platform, one console.</h1>

[![Version](https://img.shields.io/github/v/release/adhar-io/adhar-console?label=adhar%20console&color=2563EB&logo=github&logoColor=white&sort=semver)](https://github.com/adhar-io/adhar-console/releases/latest)
[![Deno](https://img.shields.io/badge/deno-2.x-000000?logo=deno&logoColor=white)](https://deno.com)
[![React](https://img.shields.io/badge/react-19.2-61DAFB?logo=react&logoColor=black)](https://react.dev)
[![Module Federation](https://img.shields.io/badge/module_federation-8_remotes-7C3AED)](./docs/architecture/module-federation.md)
[![License](https://img.shields.io/badge/license-Apache%202.0-green?logo=apache)](./LICENSE)
[![Slack](https://img.shields.io/badge/slack-join_community-4A154B?logo=slack)](https://join.slack.com/t/adhar-io/shared_invite/zt-4e93jrspf-HpEo6FRHwi1LA05TEJUCVg)

<h3>Adhar • Built with ❤️ for developers!</h3>

</div>

---

## 🧭 What is Adhar Console?

**Sanskrit: अधार (Adhāra) – Foundation**

Adhar Console is the single pane of glass for the [Adhar platform](https://github.com/adhar-io/adhar).
It doesn't replace the open-source tools underneath — it brings them together into
one tenant-aware experience that follows the **6D** software lifecycle:

| Phase        | What you do there                                                                  | Backed by                                                      |
| ------------ | ---------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| **Define**   | Issues, boards, backlog, sprints, epics, roadmap, intake, OKRs, wiki, reports      | Plane, plus console-side reports and automation                |
| **Design**   | ADRs, C4 & deployment diagrams, API specs, UX research, tokens, Visual Designer    | Mermaid, OpenAPI/AsyncAPI, `@adhar/builder`, Gitea             |
| **Develop**  | Repos, branches, PRs, builds, cloud dev environments, content, data pipelines      | Gitea, Tekton, Coder, Strapi, Airbyte                          |
| **Deliver**  | GitOps, promotion across shared dev → test → prod, rollouts, supply-chain security | Argo CD, Kargo, Argo Rollouts, Harbor, Kyverno, Trivy, cosign  |
| **Discover** | Golden signals, logs, traces, alerts, SLOs, Grafana boards, product analytics      | Prometheus/Mimir, Loki, Tempo, Grafana, Alertmanager, PostHog  |
| **Decide**   | DORA, delivery & build health, cost and BI                                         | Derived from every phase, OpenCost, Metabase                   |
| **Platform** | Kubernetes, Adhar resources, batch & workflows, marketplace                        | Kubernetes API, Crossplane, Argo Workflows, the Adhar catalogue |

Around the phases sit the **Overview**, a **Service Catalog**, **Scorecards**, the
**Adhar AI** assistant (⌘K) and a **Workspace** area for organisation, teams,
identity & access, security, billing and preferences. Each phase is documented in
[docs/phases/](./docs/phases/).

<div align="center">

<img src="./docs/assets/screenshots/overview.png" alt="Adhar Console — Overview: DORA metrics, cluster health, platform health score and resource utilization in one view" width="920" />

<em>Overview — every number read live from Kubernetes, Argo CD and Prometheus.</em>

</div>

## ✨ Highlights

- **Plan on Plane, without leaving the console.** A query language
  (`project = CON AND assignee = me ORDER BY priority`), boards with swimlanes, WIP
  limits and group-by, sprint capacity, burndown/velocity/CFD and custom reports, a
  cross-project roadmap, attachments, drafts, favourites, and the build status of
  each item's pull requests.
- **Design against the real system.** Diagrams generated from the live platform,
  ADRs kept in sync with `docs/adr` through pull requests, breaking-change diffs
  for API specs, and a repo-first Visual Designer.
- **See every service end to end.** Environments, Kargo promotions, an Argo
  CD–style resource tree, the Crossplane composition, exact running versions and
  live YAML.
- **Ship through one promotion chain.** Each project has dev → test → prod, shared
  by all of its apps and promoted by Kargo with signed images and admission policy.
- **Govern vulnerabilities and licences.** Per-project scan policy, review gates,
  and time-boxed waivers with an audit trail — enforced by CI, not just recorded.
- **Observe and decide with numbers.** Golden signals, a live service map,
  LogQL/TraceQL builders, natively rendered Grafana boards, SLO burn rates, DORA's
  four keys, OpenCost spend and Metabase dashboards.
- **Nothing hidden.** Every screen links to its upstream project, and the
  [Platform status page](./docs/phases/platform.md#platform-status-page) lists the
  real version and source of each tool. Apache 2.0.

---

## 🧩 Architecture

```mermaid
flowchart LR
  B["Browser<br/><small>SPA host + 8 federated remotes</small>"]

  subgraph origin["console.&lt;domain&gt; · one origin, one process"]
    direction TB
    S["apps/console/server.ts<br/><small>Deno.serve — serves the SPA and hosts the BFF</small>"]
    AU["/api/auth/*"]
    K8["/api/k8s/*"]
    SV["/api/svc/&lt;tool&gt;/*"]
    ST["/api/store/* · /api/prefs<br/>/api/notifications"]
    AI["/api/ai/* · /api/mcp"]
    S --- AU & K8 & SV & ST & AI
  end

  KC["Keycloak<br/><small>confidential OIDC client</small>"]
  API["kube-apiserver"]
  TOOLS["Backing tools<br/><small>Argo CD · Gitea · Harbor · Kargo<br/>Grafana · Loki · Mimir · Tempo · …</small>"]
  PG[("Postgres<br/><small>Drizzle</small>")]

  B -->|"static SPA + remotes"| S
  B -->|"fetch /api/* · HttpOnly session cookie"| S

  AU -->|"code exchange + JWKS<br/>tokens never reach the browser"| KC
  K8 -->|"as the signed-in user — their RBAC"| API
  SV -->|"upstream credential injected server-side"| TOOLS
  ST --> PG
  AI -.->|"read + propose"| API

  classDef edgeNode fill:none,stroke:#6366f1,stroke-width:1.5px
  classDef apiNode fill:none,stroke:#94a3b8,stroke-width:1px
  classDef extNode fill:none,stroke:#10b981,stroke-width:1.5px
  class B,S edgeNode
  class AU,K8,SV,ST,AI apiNode
  class KC,API,TOOLS,PG extNode
```

- **One origin, one process.** A small `Deno.serve` server hosts the built SPA,
  every federated remote and the BFF API. No SSR framework.
- **Client.** Vite SPA (React 19, TanStack Router + Query); each phase is a
  [`@module-federation/vite`](./docs/architecture/module-federation.md) remote.
- **Auth.** Confidential OIDC client: the server does the code exchange, verifies
  tokens against Keycloak's JWKS and keeps a signed session in an HttpOnly cookie.
  It **fails closed** — without Keycloak configuration it refuses to boot.
- **Kubernetes.** `/api/k8s/*` acts as the signed-in user, so the apiserver
  enforces their RBAC. Where the apiserver doesn't trust Keycloak (DOKS, EKS, GKE,
  AKS) the console's ServiceAccount impersonates the user instead
  (`K8S_AUTH_MODE=auto` picks for you).
- **Backing tools.** `/api/svc/<tool>` is an authenticated reverse proxy that
  injects the upstream credential server-side.
- **State.** Live data comes from the cluster and the tools. Postgres holds only
  the console's own state — preferences, notifications and a tenant-scoped
  document store (`/api/store/<kind>`) for OKRs, saved views, wiki pages, design
  docs, SLOs, waivers and the like. No database means `503`, never a local fallback.
- **No demo mode.** A running console always talks to real backends; the
  in-memory `.stub()` clients are for tests only.

| Concern  | Choice                                                                        |
| -------- | ----------------------------------------------------------------------------- |
| Runtime  | Deno 2 · pnpm workspaces for Vite build-time resolution                       |
| Client   | Vite 7 · React 19.2 · TanStack Router + Query · Tailwind v4 · zod             |
| UI       | `@adhar/shell-ui` (shell, data components) on the [`adhar-ui`](https://github.com/adhar-io/adhar-ui) design system |
| Server   | Standalone `Deno.serve` — SPA host + BFF                                      |
| Auth     | Keycloak OIDC → signed HttpOnly session cookie                                |
| Database | Postgres + Drizzle ORM                                                        |
| Deploy   | OCI image `ghcr.io/adhar-io/adhar-console` (mirrored to `adhario/adhar-console`) |

More in [ARCHITECTURE.md](./ARCHITECTURE.md) and [docs/architecture/](./docs/architecture/).

---

## ⚡ Getting started

> The console is a *window onto a cluster*, not a standalone app. You need an Adhar
> platform to point it at — install one with [`adhar up`](https://github.com/adhar-io/adhar)
> and check that `kubectl -n adhar-system get svc keycloak` answers.

### Develop

Needs Deno ≥ 2, pnpm ≥ 10, Node ≥ 20 and [`adhar-ui`](https://github.com/adhar-io/adhar-ui)
checked out next to this repo (or `ADHAR_UI_PATH`).

```bash
pnpm install
pnpm dev:env      # writes .env from your current kubectl context
pnpm dev          # → http://localhost:5100
```

`pnpm dev` starts the BFF (`:5099`), the Vite host (`:5100`) and the eight remotes
(`:5101–5108`); sign in through the platform's real Keycloak. Re-run `pnpm dev:env`
whenever the cluster is recreated; an `.env` older than the cluster shows up as
tools that "rejected the console's credentials".

| Command                          | What it does                                                      |
| -------------------------------- | ----------------------------------------------------------------- |
| `pnpm dev:cloud`                 | `dev:env` + `dev` in one step                                     |
| `pnpm dev:tunnel`                | Port-forwards the tools that sit behind an SSO proxy (Prometheus, Argo CD, Metabase, …) |
| `deno task dev develop platform` | Starts only the named remotes (BFF and host always come along)    |
| `pnpm check` · `deno task test`  | Type-check · unit tests                                           |
| `pnpm launch:dev`                | The public launch site, [`apps/launch`](./apps/launch/README.md)  |

Prefer to write `.env` by hand? Copy [`.env.example`](./.env.example) — every
variable is commented. The ones that matter:

| Variable | Dev value | Notes |
| --- | --- | --- |
| `KEYCLOAK_URL`, `KEYCLOAK_CLIENT_ID` | your Keycloak, `adhar-console` | client is pre-provisioned by the platform |
| `AUTH_CLIENT_SECRET` | from Secret `adhar-system/keycloak-clients` | key `ADHAR_CONSOLE_CLIENT_SECRET` |
| `AUTH_COOKIE_SECRET` | `openssl rand -base64 48` | ≥ 32 chars |
| `AUTH_PUBLIC_URL` | `http://localhost:5100` | must equal the origin in your address bar |
| `K8S_API_URL`, `DENO_CERT` | apiserver URL, PEM bundle | bundle must trust the apiserver **and** Keycloak |
| `ADHAR_DOMAIN` | your platform domain | derives every tool's `https://<tool>.<domain>` URL |
| `DATABASE_URL` | `postgres://…` | prefs, notifications and the document store |

### Run the container

```bash
cp .env.example .env       # set AUTH_PUBLIC_URL=http://localhost:3000
docker compose -f deploy/compose/docker-compose.yml up     # console + Postgres → http://localhost:3000
```

### Deploy

`adhar up` already installs the console as a platform package, with its Keycloak
client and database wired. Reference manifests (Deployment, Service, Ingress, RBAC,
database) live in [`deploy/k8s/`](./deploy/k8s/) — see [deploy/README.md](./deploy/README.md).
On a fresh install, Plane and Adhar AI connect a few minutes after the console
starts; it picks their credentials up on its own.

### When it doesn't work

| Symptom | Fix |
| --- | --- |
| Server exits on boot | Set `KEYCLOAK_URL`, `AUTH_CLIENT_SECRET`, `AUTH_COOKIE_SECRET` — it fails closed by design |
| Login loops back to sign-in | Make `AUTH_PUBLIC_URL` identical to the browser origin, port included |
| TLS errors in the BFF log | Point `DENO_CERT` at a bundle trusting both the apiserver and Keycloak CAs |
| A tool "rejected the console's credentials" | `.env` is older than the cluster — re-run `pnpm dev:env` |
| A tool can't be reached | It sits behind an SSO proxy — run `pnpm dev:tunnel` |
| `/readyz` reports `db: unconfigured` | Set `DATABASE_URL` |
| Cluster pages empty, tools fine | Your Keycloak user has no RBAC in the cluster — bind your group |

Longer walkthrough: [docs/getting-started.md](./docs/getting-started.md) ·
[docs/ONBOARDING.md](./docs/ONBOARDING.md).

---

## 🏗️ Build & release

```bash
pnpm build                                    # → apps/console/dist/
cd apps/console && deno run -A --env-file=../../.env server.ts   # → http://localhost:3000

docker build --build-context adhar-ui=../adhar-ui -f deploy/Dockerfile \
  -t ghcr.io/adhar-io/adhar-console:dev .
```

| Workflow | Trigger | Does |
| --- | --- | --- |
| [`ci.yml`](./.github/workflows/ci.yml) | push / PR | fmt, lint, type-check, test and a validation image build |
| [`version-bump.yml`](./.github/workflows/version-bump.yml) | manual | bumps `package.json`, promotes the `CHANGELOG`, pushes tag `vX.Y.Z` |
| [`release.yml`](./.github/workflows/release.yml) | `v*` tag | multi-arch image with SBOM + provenance to GHCR (and Docker Hub when `DOCKERHUB_USERNAME`/`DOCKERHUB_TOKEN` are set), then a GitHub Release |

To cut a release, run **Actions → Version bump**. Optional secrets: `RELEASE_PAT`
(lets the tag start Release automatically) and `ADHAR_UI_TOKEN` (if `adhar-ui` is
private). GHCR packages start private — make the package public or use an
`imagePullSecret`.

---

## 📁 Repository layout

```
adhar-console/
├── apps/
│   ├── console/        # Vite SPA (MF host) + server.ts (Deno server + BFF)
│   └── launch/         # Public launch / maintenance site
├── modules/            # Federated remotes: define, design, develop, deliver,
│                       #   discover, decide, platform, workspace
├── packages/
│   ├── shell-ui/       # AppShell, navigation, data components, docStore client
│   ├── api-clients/    # Typed clients for every backing tool
│   ├── auth/ · db/ · tenancy/        # OIDC, Drizzle schema, tenant scoping
│   ├── builder/        # @adhar/builder — the Visual Designer
│   ├── platform-info/  # Versions, backing-tool registry, changelog
│   └── build-config/ · mf-utils/ · utils/ · tsconfig/ · eslint-config/
├── scripts/            # dev, dev-env, dev-tunnel, build, release
├── deploy/             # Dockerfile, compose/, k8s/
└── docs/               # architecture/, phases/, guides/, getting-started.md
```

---

## 📄 License

Apache-2.0 — see [LICENSE](./LICENSE). The backing open-source tools keep their own
licenses.
