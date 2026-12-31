# syntax=docker/dockerfile:1.7

###############################################################################
# Build stage — ALWAYS runs on the build host's native platform.
#
# `deno task build` is a V8-heavy Vite build. When the multi-arch release ran
# this stage per target arch, the arm64 leg executed under QEMU emulation and
# intermittently died with "qemu: uncaught target signal 4 (Illegal instruction)".
# The built `apps/console/dist` is static JS/CSS (arch-agnostic), so build it
# once natively (`--platform=$BUILDPLATFORM`) and copy it into each target-arch
# runtime image. Only the small, I/O-bound `deno cache` of runtime deps runs on
# the target platform (see `runtime-deps`) so the cache is arch-correct.
###############################################################################
FROM --platform=$BUILDPLATFORM denoland/deno:2.1.4 AS builder

# pnpm is needed so Deno's `nodeModulesDir: auto` can resolve workspace packages
# during Vite builds. Install the statically-linked release binary (pinned to
# the repo's packageManager version) straight onto PATH — this avoids the
# get.pnpm.io installer's shell-rc/PATH + libatomic quirks and works on both
# amd64 and arm64.
ENV PNPM_VERSION=10.13.1
ENV DENO_DIR=/deno-dir
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && apt-get clean && rm -rf /var/lib/apt/lists/* \
 && ARCH="$(dpkg --print-architecture)" \
 && case "$ARCH" in \
      amd64) PNPM_ARCH=x64 ;; \
      arm64) PNPM_ARCH=arm64 ;; \
      *) echo "unsupported arch: $ARCH" >&2; exit 1 ;; \
    esac \
 && curl -fsSL "https://github.com/pnpm/pnpm/releases/download/v${PNPM_VERSION}/pnpm-linuxstatic-${PNPM_ARCH}" -o /usr/local/bin/pnpm \
 && chmod +x /usr/local/bin/pnpm \
 && pnpm --version

WORKDIR /build

# adhar-ui is a separate repo that the console consumes via Vite aliases.
# Pass it as an additional BuildKit build context:
#
#   docker build \
#     --build-context adhar-ui=../../Adhar/AdharWS/adhar-ui \
#     -f deploy/Dockerfile \
#     -t <registry>/adhar-console:$TAG \
#     .
#
COPY --from=adhar-ui . /build/adhar-ui
ENV ADHAR_UI_PATH=/build/adhar-ui

# Pull in manifests first so pnpm + deno can cache deps before source changes.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml* .npmrc deno.json turbo.json tsconfig.base.json ./
COPY packages/ packages/
COPY apps/ apps/
COPY modules/ modules/
COPY scripts/ scripts/

RUN pnpm install --frozen-lockfile || pnpm install

# `deno task build` runs scripts/build.ts which:
#   1. Builds every federated remote in parallel (modules/<m>/dist/).
#   2. Builds the host as a Vite SPA (apps/console/dist/).
#   3. Stages each remote's dist under apps/console/dist/mf/<m>/ so the runtime
#      serves the host SPA + every remote from a single origin.
RUN deno task build

###############################################################################
# Runtime-deps stage — runs on the TARGET platform (per arch).
#
# Warms the Deno GLOBAL cache (DENO_DIR) for the standalone server's runtime
# deps (jose, drizzle, postgres, …) — server-only, not pulled by the client
# build. This is a light, I/O-bound step (no Vite/V8 build), so it is safe under
# QEMU and it fetches the arch-correct npm packages for the image being built.
# `--node-modules-dir=none` resolves straight from the global cache so the
# runtime image can drop the multi-hundred-MB node_modules dir entirely; this
# also cuts cold-start time dramatically (no giant node_modules to scan).
###############################################################################
FROM denoland/deno:2.1.4 AS runtime-deps

ENV DENO_DIR=/deno-dir
WORKDIR /build

# NOTE: deliberately no `deno.lock` — the repo's lockfile (v5) is newer than the
# pinned Deno base can parse, and the builder stage never shipped it either.
COPY deno.json ./
COPY packages/ packages/
COPY apps/console/deno.json apps/console/deno.json
# The launch site is a workspace member too; its config must exist for the
# workspace to resolve while caching (its sources are not shipped in this image).
COPY apps/launch/deno.json apps/launch/deno.json
COPY apps/console/server.ts apps/console/server.ts
COPY apps/console/app apps/console/app
# Module member configs must exist for the workspace to resolve while caching;
# only their deno.json is needed (remotes are pre-built into dist/mf).
COPY modules/ modules/

# Retried: this step downloads every runtime npm/jsr package with no lockfile,
# and one dropped registry request failed the CI build of v0.1.227 while the
# release build of the same commit, minutes apart, passed. A real resolution
# error fails all three attempts and still fails the build.
RUN for attempt in 1 2 3; do \
      deno cache --node-modules-dir=none \
        apps/console/server.ts packages/db/src/index.ts packages/auth/src/server-index.ts \
        && exit 0; \
      echo "deno cache failed (attempt $attempt of 3); retrying" >&2; \
      sleep $((attempt * 10)); \
    done; \
    exit 1

# The runtime only ships packages/ + apps/console (federated remotes are
# pre-built into dist/mf; the launch site is its own deployable). Drop
# modules/* and apps/launch from the workspace list so Deno doesn't fail on
# missing member configs at startup. The @adhar/*
# import map (unchanged) still resolves every runtime dependency.
RUN deno eval \
    "const p='/build/deno.json'; const j=JSON.parse(Deno.readTextFileSync(p)); j.workspace=(j.workspace||[]).filter((w)=>!String(w).startsWith('./modules/') && String(w)!=='./apps/launch'); Deno.writeTextFileSync(p, JSON.stringify(j,null,2));"

###############################################################################
# Runtime stage — small Deno server hosting the SPA + BFF API.
###############################################################################
FROM denoland/deno:2.1.4 AS runtime

ENV DENO_DIR=/deno-dir
ENV NODE_ENV=production
ENV DENO_ENV=production
ENV DENO_NO_UPDATE_CHECK=1
ENV PORT=3000
# Release version baked in by CI (`--build-arg ADHAR_CONSOLE_VERSION=<tag>`) so
# /api/config reports the real build; a Deployment env override still wins.
ARG ADHAR_CONSOLE_VERSION=dev
ENV ADHAR_CONSOLE_VERSION=${ADHAR_CONSOLE_VERSION}

WORKDIR /build/apps/console

# The global Deno cache (owned by the deno user) holds every runtime dep, so we
# ship NO node_modules — the image is small and cold-start is fast. Runtime
# sources + the arch-correct Deno cache come from `runtime-deps` (target
# platform); the built SPA comes from `builder` (native, arch-agnostic).
COPY --from=runtime-deps --chown=deno:deno /deno-dir /deno-dir
COPY --from=runtime-deps /build/deno.json /build/deno.lock* /build/
COPY --from=runtime-deps /build/packages /build/packages
COPY --from=runtime-deps /build/apps/console/deno.json ./deno.json
COPY --from=runtime-deps /build/apps/console/server.ts ./server.ts
COPY --from=runtime-deps /build/apps/console/app ./app
COPY --from=builder /build/apps/console/dist ./dist

EXPOSE 3000
# Numeric UID:GID of the base image's `deno` user. A NAMED user can't be
# verified by the kubelet, so a pod with `runAsNonRoot: true` (as in
# deploy/k8s/deployment.yaml) and no explicit `runAsUser` fails with
# "image has non-numeric user (deno), cannot verify user is non-root".
USER 1993:1993

# Container-level liveness for plain Docker / Compose (Kubernetes ignores this
# and uses the Deployment's probes). `/healthz` is dependency-free; a fresh
# `deno eval` is used because the image ships no curl/wget. `--no-config` keeps
# it from resolving the workspace config, so it works on a read-only rootfs.
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD ["deno", "eval", "--no-config", "const r = await fetch('http://127.0.0.1:' + (Deno.env.get('PORT') ?? '3000') + '/healthz'); Deno.exit(r.ok ? 0 : 1)"]

# Keep the base image's tini + docker-entrypoint.sh (proper PID-1 signal
# forwarding); it prepends `deno` to these CMD args → `deno run …`.
#   -A                    : allow-all — never crash on a missed permission.
#   --no-lock             : don't (re)write the root-owned lockfile.
#   --cached-only         : never reach the network for modules at boot.
#   --node-modules-dir=none : resolve deps from the global cache, not a
#                             node_modules dir (fast start, small image).
CMD ["run", "-A", "--no-lock", "--cached-only", "--node-modules-dir=none", "server.ts"]
