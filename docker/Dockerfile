# Magick Agency server image. Build from the repo root:
#
#   docker build -f docker/Dockerfile -t magick-agency-server .
#
# Two stages. The build stage is a pnpm workspace build: esbuild bundles
# `apps/server` and the `@magick-agency/*` packages into dist/, then `pnpm deploy`
# lays out only the server's production node_modules. The runtime stage adds the
# audio decoders, the bundle, those node_modules and the migrations. No metrics
# port is exposed (no metrics endpoint; docs/status.md "Not built").
#
# Node: `node:24-slim` (the LTS line; .nvmrc and CI run the same major), pinned by digest (SEC127, docs/security.md §7) so a rebuild gets
# the same base until the pin is moved on purpose: Dependabot (.github/dependabot.yml) proposes
# the new digest weekly. dist/migrate.js loads node-pg-migrate (ESM-only) from a CJS bundle
# through require(esm), on by default from 22.12.
#
# DEPLOYMENT INVARIANTS (docs/operations.md "Deployment invariants"; the code
# cannot enforce them):
#   1. ONE replica. The agency runtime, the bridge's unstored-token memo, the
#      reaper, retention and partition jobs all assume a single process (D2).
#   2. Reachable ONLY through exactly TRUST_PROXY_HOPS proxies. Never publish
#      port 3021; put it behind the proxy (docker/docker-compose.prod.yml does:
#      TLS terminator + nginx = 2).
#   3. NODE_ENV=production (set below) turns Postgres TLS on, and the server
#      certificate is VERIFIED: against Node's roots, or DB_SSL_CA (the PEM text
#      of a private CA) when set. DB_SSL_REJECT_UNAUTHORIZED=false is the only
#      opt-out. TLS parameters in DATABASE_URL are refused at boot.
#   4. Redis persists (AOF or RDB) and never evicts (`noeviction`): a call token
#      lost early is refused and cuts the live call (Q6).
#   5. Stop grace >= 45s: shutdown drains completion emails for up to 30s and
#      Docker's default grace is 10s.

# ── Stage 1: Build backend ───────────────────────────────────────────
FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS api-builder
WORKDIR /repo
RUN corepack enable
# Manifests first, so the dependency layer is cached until a lockfile or
# package.json changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
# The dependency patches pnpm-workspace.yaml names (SEC120): every install needs them.
COPY patches/ patches/
COPY apps/server/package.json apps/server/
# The packed GosSIP SDK the manifest names (docs/gossip.md §8): the install needs it.
COPY apps/server/vendor/ apps/server/vendor/
# The report renderer (RP15) is a devDependency of the server, for
# AGENCY_REPORTS_RENDERER=inline in development and the server's tests. This image does not carry
# it: production renders on the Lambda (sqs) and the image has no Chromium. Only its manifest is
# copied, because pnpm resolves every workspace link of the server (devDependencies included)
# when it installs and deploys. `--filter-prod` keeps the renderer's own dependencies out of
# the install, `deploy --prod` keeps the renderer out of /out, and the bundle never imports it
# (a dynamic import the server makes only under `inline`, which then logs at boot that the
# renderer cannot be loaded).
COPY apps/report-renderer/package.json apps/report-renderer/
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
COPY packages/domain/package.json packages/domain/
COPY packages/observability/package.json packages/observability/
RUN pnpm install --frozen-lockfile --filter-prod @magick-agency/server...
COPY tsconfig.base.json ./
COPY packages/ packages/
COPY apps/server/ apps/server/
RUN pnpm --filter @magick-agency/server build
# The server's production dependencies only, as a self-contained directory
# (dist/ comes along: it is in the package directory).
RUN pnpm --filter @magick-agency/server deploy --prod --legacy /out

# ── Stage 2: Production runtime ──────────────────────────────────────
FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /app
# mpg123 + sndfile-programs are the CLI packages, and that is load-bearing: the
# library-only packages (libmpg123-0 / libsndfile1) ship no binaries and are
# unusable from Node without FFI. They decode customer audio-file announcements
# (mp3 via mpg123, wav/ogg via sndfile-convert) to PCM16 so WebSocket-only
# carriers can stream them. Measured cost +14 MB — full ffmpeg would be +395 MB
# and is only needed for AAC/M4A, which we reject at upload instead.
RUN apt-get update && apt-get install -y --no-install-recommends \
    libsamplerate0 mpg123 sndfile-programs && rm -rf /var/lib/apt/lists/*
COPY --from=api-builder /out/dist ./dist
COPY --from=api-builder /out/node_modules ./node_modules
COPY --from=api-builder /out/package.json ./
COPY packages/db/migrations ./migrations
# The inbound calls' standard recordings (apps/server/assets/inbound/README.md): read from beside
# dist/ on first use (src/agency/inbound/inbound-standard-clip-files.ts walks up from dist/).
COPY apps/server/assets ./assets
COPY docker/entrypoint.sh ./entrypoint.sh
ENV NODE_ENV=production
EXPOSE 3021
USER node
ENTRYPOINT ["./entrypoint.sh"]
