# Magick Agency

Human-agent outbound power dialing, as one self-contained application. Documentation starts at
[`docs/README.md`](docs/README.md): status, intent and delivery plan, architecture, modules and
decisions.

## Layout

```
apps/server/         one Fastify process: identity, tenancy, super-admin auth, API,
                     station WS, carrier webhooks + media WS, voice engine, guard,
                     pacing, analysis worker, sweeps, retention
apps/console/        Vite + React: agent, supervisor, team, invites, accounts, settings
apps/super-admin/    Vite + React: tenants and accounts, users, numbers, limits, settings, flags, usage
apps/mobile/         Flutter: the agent-only app for Android and iOS (sign in, take calls,
                     outcomes, own performance); its dev setup is apps/mobile/dev-setup.md
apps/e2e/            the golden end-to-end suite: Playwright with a simulated carrier and vendors
packages/contracts/  wire contract shared by server and UIs (lead-owned)
packages/domain/     pure agency rules
packages/db/         pg pool, repositories, the squashed baseline migration
packages/observability/  logger, OTel, metric declarations
docker/              dev Postgres + Redis; the production image, nginx and compose file
```

Production: `docker/docker-compose.prod.yml`. [`DEPLOYMENT.md`](DEPLOYMENT.md) walks through a
cloud deployment on your own domain, step by step; [`docs/operations.md`](docs/operations.md)
explains the settings and invariants behind it.

## Dev setup

### 1. Prerequisites

- **Node 24 or newer** (`.nvmrc` pins 24). `.npmrc` sets `engine-strict`, so an older Node fails at install.
- **pnpm 10.30** (`corepack enable` picks it up from `packageManager`).
- **Docker**, for Postgres and Redis.
- `mpg123` and `sndfile-programs` (`brew install mpg123 libsndfile` on macOS): the server decodes uploaded recordings with them. The audio decode unit test and the golden e2e suite (`pnpm e2e` refuses to start without them) need them.

### 2. Install and start the infra

```bash
pnpm install
pnpm infra:up      # Postgres on 5436, Redis on 6383; waits until both are healthy
```

The first start creates two databases, `magick_agency` (dev) and `magick_agency_test`.
Redis db 0 is for dev and dbs 1-4 are for tests (one per integration worker). These ports belong only to agency. Never point
anything at 5432/5433/5434/6379/6380/6381; other local stacks use them.

### 3. Configure the server

```bash
cp apps/server/.env.example apps/server/.env
```

The defaults are enough for the server to boot. The server reads `apps/server/.env` from its
own directory. Add these as you need them:

| Variable | Needed for |
|---|---|
| `SUPER_ADMIN_JWT_SECRET` (16+ chars; 32+ to boot without an error) and `TELEPHONY_CREDENTIAL_KEYS` + `TELEPHONY_CREDENTIAL_ACTIVE_KEY` (`v1:<openssl rand -base64 32>`, `v1`) | The `/super-admin` API. Without the secret those routes are not registered; without the keyring no super-admin can finish signing in (two-step sign-in seals its secret with it, docs/security.md §3). |
| `FIREBASE_PROJECT_ID` (no service account needed) | Console login. Without Firebase, outside production, every token check fails with 401. `FIREBASE_AUTH_EMULATOR_HOST` is also read. |
| `TELEPHONY_ENABLED_PROVIDERS=voicelink`, `VOICELINK_*` | Placing real calls. Once VoiceLink is enabled, its fields are required at boot. |
| `S3_AUDIO_BUCKET`, `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Contact-list (CSV) uploads, rejected-row exports and abandon clips. Without them every upload fails with "S3 client not initialized". `aws/README.md` provisions a bucket and IAM user per environment and prints these lines. |
| `MAILJET_API_KEY`, `MAILJET_API_SECRET` | Sending invite and notification mail. |
| `CONSOLE_BASE_URL` | Invite links, e.g. `http://localhost:5175`. |

`.env.example` explains the rest: call analysis (transcription, the AI provider, audio input),
recording hosts and playback links, proxy hops, Postgres TLS, retention, Redis persistence and
OpenTelemetry.

### 4. Run the migration

`node-pg-migrate` runs from `packages/db` and does not read the server's `.env`, so export the URL first:

```bash
export DATABASE_URL=postgresql://magick_agency:magick_agency_password@localhost:5436/magick_agency
pnpm migrate:up
```

### 5. Create the first super-admin

No admin is seeded. Create the first one once (this needs `DATABASE_URL` from step 4):

```bash
cd apps/server
SUPER_ADMIN_PASSWORD='choose-at-least-12' pnpm tsx scripts/create-super-admin.ts --email you@example.com --name "Your Name"
```

Add `--system` if this admin should never be removable. Every later admin is created from the super-admin UI.
The password is at least 12 characters. The first sign-in sets up two-step sign-in with an
authenticator app (the page shows a QR code and the key) and shows ten recovery codes once.

### 6. Configure the console (for login)

The console signs in with Firebase. Put the web app config in `apps/console/.env.local`
(git-ignored) and fill in the `VITE_FIREBASE_*` values:

```bash
cp apps/console/.env.example apps/console/.env.local
```

Use the same Firebase project as the server's `FIREBASE_PROJECT_ID`. `VITE_API_BASE_URL` can
stay unset in dev: both UIs proxy API calls to `localhost:3021`.

Reports (PDF and Excel exports) need an S3 bucket, a Chromium and a feature flag on top of this;
[`REPORTS_SETUP.md`](REPORTS_SETUP.md), Path A, has the steps.

### 7. Start everything

In three terminals:

```bash
pnpm --filter @magick-agency/server dev        # http://localhost:3021 (tsx watch)
pnpm --filter @magick-agency/console dev       # http://localhost:5175
pnpm --filter @magick-agency/super-admin dev   # http://localhost:5176
```

Check the server with `curl localhost:3021/healthz` (process up) and `curl localhost:3021/readyz`
(Postgres and Redis reachable).

### 8. The agent mobile app (optional)

The Flutter app in `apps/mobile` talks to the same local server. It needs its own toolchain
(Flutter 3.47.7, JDK 17, the Android SDK, and Xcode on a Mac for iOS):
[`apps/mobile/dev-setup.md`](apps/mobile/dev-setup.md) walks through it on Linux and macOS, from
installing the SDKs to running on an emulator, a simulator or a phone. What the app does and how it
is built: [`docs/mobile.md`](docs/mobile.md).

### Resetting and stopping

```bash
pnpm infra:down     # stop the containers, keep the data
pnpm infra:reset    # stop and drop the volume; run infra:up and migrate:up again after this
```

### Moving to a new Postgres major

The dev Postgres keeps each major in its own volume (`pg19data` for 19), because a major cannot
read an older one's files. After a pull that moves it, `pnpm infra:up` starts the new major on an
empty volume: run `pnpm migrate:up` again, as after `infra:reset`. The old volume
(`magick-agency_pgdata` for 16) is not touched.

To keep your dev data, dump it with the old major before you pull:

```bash
docker exec magick-agency-postgres pg_dump -U magick_agency -Fc magick_agency > ~/agency-dev.dump
```

If you pulled and ran `infra:up` first, dump from the old volume instead:

```bash
docker run --rm -v magick-agency_pgdata:/var/lib/postgresql/data postgres:16-alpine sh -c 'docker-entrypoint.sh postgres >/dev/null 2>&1 & until pg_isready -q -U magick_agency; do sleep 1; done; pg_dump -U magick_agency -Fc magick_agency' > ~/agency-dev.dump
```

Then, after `pnpm infra:up` on the new major, restore it into the empty database first and run the
migrations after (the dump brings its own migration history, so `migrate:up` applies only what is
newer):

```bash
docker exec -i magick-agency-postgres pg_restore -U magick_agency -d magick_agency --no-owner < ~/agency-dev.dump
```

```bash
pnpm migrate:up
```

Once you no longer need it, remove the old volume with `docker volume rm magick-agency_pgdata`.
`infra:reset` drops only the current major's volume.

### Working in more than one git worktree

All worktrees share the same Postgres and Redis. If two of them run the integration suites
together, they wipe each other's rows. Integration files run in parallel, each worker on its own
copy of the test database (`<dbName>_w<N>`, made afresh by the test setup before each file) and
its own Redis db, so a worktree owns a range of Redis dbs: `redisDb` to `redisDb + workers - 1`
(by default dbs 1-4, fewer on a machine with fewer cores). Give each other worktree its own test
database and a Redis range that does not overlap, `workers` included so the range does not
depend on the machine, in an untracked `.test-env.local.json` at the repo root:

```json
{ "dbName": "magick_agency_test_wt1", "redisDb": 5, "workers": 4 }
```

The database name must start with `magick_agency_test` and must not end in `_w<N>` (the
worker copies' names), the Redis range must stay within 1-15,
and `workers` (or `TEST_WORKERS`) is how many files run at once (1 runs them one at a time). The
server's integration run refuses to start while another client is on one of its Redis dbs. The
test setup makes the per-worker copies but not the database itself, so create it once:

```bash
docker exec magick-agency-postgres createdb -U magick_agency magick_agency_test_wt1
```

## Checks

```bash
pnpm lint               # tsc --noEmit over src and tests, every package
pnpm test               # unit
pnpm test:integration   # real Postgres/Redis; needs pnpm infra:up
pnpm e2e                # golden end-to-end suite in a browser, every vendor simulated (on demand)
```

`pnpm e2e` brings up its own stack (a fresh `magick_agency_e2e` database, the built UIs, the
server, a simulated carrier) and runs the Playwright specs; it uses Postgres and Redis on the ports
above, starting them if they are not up. It is not part of regular CI: run it before merging a
feature, or from the manual E2E (golden) workflow. See [`docs/e2e.md`](docs/e2e.md).

The mobile app's checks (`flutter analyze`, `flutter test`, the contract drift check) are listed in
[`apps/mobile/dev-setup.md`](apps/mobile/dev-setup.md), "Before you push".

Run a single package's tests from inside its directory (dotenv resolves from
cwd). Never point anything at 5432/5433/5434/6379/6380/6381: other local stacks use
them.
