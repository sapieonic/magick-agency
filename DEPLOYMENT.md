# Deploying Magick Agency

A step-by-step guide to running Magick Agency in the cloud on your own domain. It walks through one
reference setup end to end (AWS, Mumbai region), then covers a load-balancer variant, other
clouds and day-2 work. It turns the production packaging in `docker/` into a sequence of steps.
The reasoning behind each setting (proxy hops, Postgres TLS, Redis persistence, shutdown grace)
lives in [`docs/operations.md`](docs/operations.md); read that before changing anything this guide
tells you to keep.

Throughout, `agency.example.com` stands for your console domain and `203.0.113.10` for your
server's public IP. Replace both.

## 1. What you are deploying

```
 agents, supervisors (browser) ──┐   https / wss :443
 VoiceLink webhooks + media WS ──┤
                                 ▼
 ┌─────────────────────────── one VM ────────────────────────────┐
 │  TLS terminator (Caddy on the host, or a cloud load balancer) │
 │          │  http to 127.0.0.1:8080                            │
 │          ▼                                                    │
 │  web    nginx: console SPA, reverse proxy (:8080)             │
 │         super-admin SPA (127.0.0.1:8081: tunnel, or own site) │
 │          │                                                    │
 │          ▼                                                    │
 │  server :3021 (never published) ◄──► redis (AOF, noeviction)  │
 └──────────┼────────────────────────────────────────────────────┘
            ├──► Supabase Postgres (TLS, verified)
            └──► S3, Firebase, VoiceLink API, Mailjet, AI APIs
```

`docker/docker-compose.prod.yml` runs three containers: `server`, `web` (nginx with both UIs) and
`redis`. Postgres is not in the stack: the database is a Supabase project, reached over verified
TLS. You add two pieces in front: a TLS terminator and a DNS record.

Rules that hold whatever cloud you pick (details in `docs/operations.md`, "Deployment invariants"):

- **One replica of `server`.** Never scale it out or run two copies against one database.
- **Exactly two proxies in front of the server**: your TLS terminator plus the bundled nginx, so
  `TRUST_PROXY_HOPS=2`. Port 3021 is never reachable, and :8080 is reachable only from the
  terminator.
- **The super-admin UI (:8081) is never open to the internet.** nginx binds it to loopback. Reach it
  over an SSH or Session Manager tunnel or a VPN, or publish it through Caddy on its own domain
  behind an IP allow-list (section 8.4, which lists what that costs; docs/security.md SEC51).
- **Redis persists and never evicts.** The compose file's Redis already does both.
- **Stop grace of at least 45 s.** The compose file sets it.
- **One public HTTPS origin for the console and the carrier.** VoiceLink's webhooks and media
  socket come in on the same domain as the console, under `/api/*`.

## 2. Before you start

Collect these first. Some of them take days to arrive.

| What | Why | Where it goes |
|---|---|---|
| A domain you control, and access to its DNS | The console's public origin, the carrier's webhook base, TLS | DNS record, Caddyfile, `docker/.env` |
| An AWS account (or another cloud for the VM, see section 11) | VM, S3, the optional reports renderer | |
| A Supabase project, on a paid plan for production | Postgres: all business data | `DATABASE_URL`, `DB_SSL_CA` |
| A Firebase project with a web app, and Email/Password and Google sign-in enabled | Console sign-in | `FIREBASE_PROJECT_ID`, `VITE_FIREBASE_*` |
| A VoiceLink account: API base URL, username, password, numbers | Real calls (required in production; boot refuses without it) | `VOICELINK_*` |
| A Mailjet account and a sender domain you can add DNS records to | Invite and campaign-completion mail | `MAILJET_*` |
| Optional: Gemini and/or OpenAI-compatible API keys | Post-call analysis | see `apps/server/.env.example` |
| Optional: Grafana Cloud OTLP endpoint and token | Metrics, traces, alerts | `OTEL_*`, [`grafana/README.md`](grafana/README.md) |

Tools on your laptop: `git`, `ssh`, the AWS CLI or console access, and Terraform 1.10+ (for the S3
bucket and, optionally, the VM and the reports renderer; with reports, also Node 24 and pnpm 10,
because the plan builds the renderer). You do not need Node or pnpm on the server; Docker builds
everything.

## 3. Provision the cloud resources (AWS reference)

Use one region for everything, the Supabase project included. `ap-south-1` (Mumbai) is the S3
default in the config and sits close to the carrier; Supabase offers the same region.

**Terraform shortcut for 3.1 (the app group) and 3.2.** `aws/terraform` can create the VM, its
security group and the Elastic IP for you: set `create_server = true` in the environment's tfvars
(see [`aws/README.md`](aws/README.md), "The server VM"). It also installs Docker (with the compose
and buildx plugins), Caddy and git at first boot and makes a swap file, so step 5 shrinks to a
check and a clone. The database is Supabase (3.3), outside your VPC: no security group allows it,
and you restrict it on Supabase's side to the VM's Elastic IP instead.

### 3.1 Network and security groups

The default VPC works. Create one security group:

| Group | Inbound | Notes |
|---|---|---|
| `agency-app` (the VM) | TCP 443 and 80 from `0.0.0.0/0`; TCP 22 from your own IP only, or not at all (see below) | 80 is needed for Let's Encrypt and the http→https redirect. Do not open 8080, 8081 or 3021 |

Outbound: allow all (the server calls Supabase on 5432, VoiceLink, Firebase's key endpoint,
Mailjet, S3 and the AI APIs; with ringing away phones, step 8.7, also `oauth2.googleapis.com` and
`fcm.googleapis.com` on 443, and for iOS `api.push.apple.com` or `api.sandbox.push.apple.com` on
443). If you restrict egress, allow those hosts.

**Shell access without an open SSH port.** Two AWS console options work from the browser, under
the instance's *Connect* button:

- **Session Manager:** needs an instance role with `AmazonSSMManagedInstanceCore` and no inbound
  port. You land as `ssm-user`, which is not in the `docker` group: run `sudo -iu ubuntu` first.
  It also forwards ports, which replaces the SSH tunnel in step 8.4.
- **EC2 Instance Connect:** a real SSH session as `ubuntu`, with a short-lived key the console
  pushes. It needs TCP 22 open to AWS's Instance Connect range for the region (the managed prefix
  list `com.amazonaws.<region>.ec2-instance-connect`), not to the internet.

`aws/terraform` sets up both (`enable_ssm`, on by default; `enable_instance_connect`).

### 3.2 The VM

- **Image:** Ubuntu 26.04 LTS.
- **Size:** 2 vCPU and 4 GB RAM (`t3.medium`, or `t4g.medium` on arm64) is the `aws/terraform`
  default, with a 2 GB swap file for the image build's peak. Two things to know at that size: the
  server is allowed up to a 4 GB heap (`docker/entrypoint.sh`), which is all of the RAM, so under
  memory pressure the kernel's OOM killer can end the process (and every live call) before V8 cleans
  up; and the image build runs on the same box. 8 GB (`t3.large`) leaves headroom for both. None of
  this is measured; watch memory under real load.
- **Disk:** 20 GB gp3 is the `aws/terraform` default, and enough if you prune after deploys
  (section 12, "Logs, monitoring, backups"). Docker images, build cache, the swap file and logs
  (capped at 5 × 20 MB per container) live here.
- **Security group:** `agency-app`.
- **Elastic IP:** allocate one and associate it with the instance. This is the address your DNS
  record points at, and the address VoiceLink and other vendors see your server's requests come
  from. If your VoiceLink account allow-lists API callers, give them this IP.

### 3.3 Postgres (Supabase)

The database is a Supabase project. Only its Postgres is used: the app has its own sign-in
(Firebase), storage (S3) and API, so Supabase Auth, Storage and the Data API stay unused.

- **Project:** a new project in the VM's region (*South Asia (Mumbai)* for `ap-south-1`), on a paid
  plan for production: free projects pause when idle and come without backups. Keep
  the database password it asks for; it goes into `DATABASE_URL`.
- **Postgres version:** Supabase picks the major version (shown under *Settings → Infrastructure*).
  The dev stack and CI run 19, and CI also runs the db suite (every migration) on 17, taken as
  production's major (`ci.yml`, "Integration (db, production's Postgres)"): when the project's
  major moves, move that job's image with it. When a project is on yet another major, run a
  release's migrations on a staging project before production.
- **Database:** `postgres`, the one the project comes with. The server's tables go in `public`.
- **Extensions:** the schema needs `uuid-ossp`. Supabase has it on in every project, in the
  `extensions` schema, so the first migration's `CREATE EXTENSION IF NOT EXISTS "uuid-ossp"`
  changes nothing, and `uuid_generate_v4()` resolves because the `postgres` role's `search_path`
  includes `extensions`. Step 5.1 checks it. If it reports `function uuid_generate_v4() does not
  exist`, run `alter role postgres set search_path = "$user", public, extensions;` in the SQL
  editor and check again. A role setting applies to new connections only, and the pooler keeps
  its connections open: if the check still fails, restart the project (*Settings → General →
  Restart project*) and run it once more.
- **Network:** *Database settings → Network Restrictions*: allow only the VM's Elastic IP
  (`<ip>/32`). *SSL Configuration*: turn on *Enforce SSL on incoming connections*.
- **Size:** the compute size sets `max_connections`. The server's pools must fit it (and, through
  the pooler, the pool size: see "Which connection string" below and
  [`docs/operations.md`](docs/operations.md), "Postgres connections").
- **Backups:** paid plans take daily backups; point-in-time recovery is an add-on. Take your own
  dump before a release that adds a migration (section 12). Turning on point-in-time recovery,
  the recovery targets and a restore drill: [`db-hygiene.md`](db-hygiene.md) §3.

**Which connection string.** The *Connect* panel in the dashboard offers three. The server keeps a
pool of long-lived connections, and runs the migrations at start with node-pg-migrate, which holds
a session-level advisory lock for the whole run:

| Option | Host and user | Use it |
|---|---|---|
| Direct connection | `db.<project ref>.supabase.co:5432`, user `postgres` | When the VM can reach it: it resolves to IPv6 only unless the project has the IPv4 add-on, and the default VPC (and the `aws/terraform` VM) is IPv4 only. One hop fewer |
| Shared pooler, session mode | `aws-…-<region>.pooler.supabase.com:5432` (as the panel shows it), user `postgres.<project ref>` | **The default** on an IPv4 VM. Each of the server's connections keeps one Postgres connection for its life, so it behaves like the direct connection, advisory locks and all. Its *pool size* (*Database settings → Connection pooling*) caps the connections, so set it to at least the server's planned sum |
| Transaction mode | port `6543` | **Never.** It hands each transaction to any backend, so session state (the migration lock among it) does not hold |

Do not add the panel's `?sslmode=…` or any other parameter to the URL; boot refuses them (6.1).

**TLS.** Supabase's server certificates are signed by Supabase's own root CA, which is not in
Node's trust store, so the server needs it as `DB_SSL_CA`. Download it from *Database settings →
SSL Configuration → Download certificate* (`prod-ca-2021.crt`); you check it in step 5.1 and set
it in step 6.1.

### 3.4 S3 bucket and keys

`aws/terraform` creates the bucket and an IAM user with exactly the permissions the server uses.
Follow [`aws/README.md`](aws/README.md) with `environment = "production"` (or `staging`). The
Terraform state goes to an S3 bucket, so any machine with AWS access can apply later; on a new AWS
account, create that bucket first (`aws/README.md`, "State"). At the end, print the four lines the server needs and
keep them for step 5:

```bash
terraform output -raw server_env
```

The server talks to AWS S3 itself (there is no custom endpoint setting), so keep the bucket on AWS
even if you run the rest on another cloud.

**Without a long-lived key** (recommended once the VM runs; SEC125–SEC126): with the VM from
`aws/terraform`, the server can use the VM's instance role instead of the access key, and a key
that stays can be bound to the VM's addresses. Both are off by default and turned on in the order
in [`aws/README.md`](aws/README.md), "Server credentials".

### 3.5 Reports renderer (optional)

Agent, campaign and account reports ([`docs/reports.md`](docs/reports.md)) render PDF and Excel
files with headless Chromium. In production that runs outside the server: an SQS queue and a
Lambda, created by the same `aws/terraform` with `enable_reports = true`, the only setting it
needs. Its plan builds the Lambda zip from your checkout and fetches the Chromium layer (checksum
pinned), and the apply publishes both and generates the callback secret in SSM.
[`aws/README.md`](aws/README.md) ("Reports") has the detail, and
[`REPORTS_SETUP.md`](REPORTS_SETUP.md) walks through the whole first-time setup, Path B. Skip this
section if reports stay off. Nothing here deploys it from CI: you apply by hand, from the
release's tag, and on every release you apply it **before** you deploy the server (aws/README.md,
"Deploy order").

At the end, print the reports lines for step 6.4 (the second reads the secret from SSM):

```bash
terraform output -raw reports_server_env; echo
sh -c "$(terraform output -raw reports_callback_secret_env_command)"
```

## 4. Map your domain

Do this as soon as the Elastic IP exists. DNS can take a while to propagate, and Caddy needs the
record in place before it can get a certificate.

### 4.1 The DNS record

At your DNS provider (Route 53, Cloudflare, GoDaddy, Namecheap, ...), add:

| Type | Name | Value | TTL |
|---|---|---|---|
| `A` | `agency` (for `agency.example.com`) | `203.0.113.10` (the Elastic IP) | 300 |

Use a subdomain rather than the bare apex unless your provider supports `ALIAS`/`ANAME` records
(you need that for the load-balancer variant in section 10). Check it from your laptop:

```bash
dig +short agency.example.com
```

It should print the Elastic IP.

**Cloudflare users: set the record to "DNS only" (grey cloud).** Proxying through Cloudflare adds
a third proxy in front of the server, so `TRUST_PROXY_HOPS=2` would be wrong. It also puts
Cloudflare's own WebSocket and upload limits in front of a 512 MiB roster upload and shift-long
station sockets. An Excel upload is also converted before the server answers, which can take up
to 5 minutes with no bytes sent back, longer than Cloudflare's proxy waits for an answer. If you
want Cloudflare's proxy anyway, set `TRUST_PROXY_HOPS=3` and test uploads (Excel ones included)
and long calls first.

Optional: if your domain has `CAA` records, add one allowing `letsencrypt.org`, or Caddy cannot get
a certificate.

### 4.2 Mail DNS records (Mailjet)

Mailjet only delivers from a verified sender. In Mailjet, go to *Account settings → Sender domains
& addresses*, add your domain, and create the `TXT` records it shows you: SPF (the value contains
`include:spf.mailjet.com`) and DKIM (a `mailjet._domainkey` record). If the domain already has an
SPF record, add the `include:` to it rather than creating a second one. Wait until Mailjet shows
both as valid, then use an address on that domain as `MAILJET_FROM_EMAIL`. The default sender
(`noreply@sapionic.ai`) only works if you have verified that domain.

## 5. Prepare the host

Get a shell on the VM (`ssh ubuntu@203.0.113.10`, or one of the console options in 3.1) and install
Docker and Caddy.

**If `aws/terraform` created the VM (`create_server`), skip the installs.** First boot already did
them. As `ubuntu`, check that it finished and that everything is there, then go to cloning the
repository:

```bash
cloud-init status --wait
```

```bash
docker compose version && docker buildx version && caddy version && swapon --show && groups
```

`status: done`, four versions, a `/swapfile` line and `docker` in the groups. If `docker buildx` is
missing (an instance launched before the module installed it), run
`sudo apt-get install -y docker-buildx`. If the status is `error`, the reason is in
`/var/log/cloud-init-output.log`; the manual steps below do the same work.

On any other VM:

```bash
curl -fsSL https://get.docker.com | sudo sh
```

```bash
sudo usermod -aG docker $USER && exit
```

Log back in so the group change applies, then install Caddy from its official apt repository
(the steps are from Caddy's install docs, "Debian, Ubuntu, Raspbian"):

```bash
sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt-get update && sudo apt-get install -y caddy
```

Clone the repository (a read-only deploy key on the repo is the usual way) and check out the
commit or tag you are deploying:

```bash
git clone <repo url> ~/magick-agency
```

```bash
cd ~/magick-agency && git checkout <tag or commit>
```

**Docker and host firewalls.** Docker writes its own iptables rules, so ports it publishes bypass
`ufw`. That is why the compose file binds :8080 and :8081 to `127.0.0.1`. Keep those binds; the
security group is your real firewall.

### 5.1 Check the database connection first

Copy the CA certificate from step 3.3 to the VM as `~/supabase-ca.pem` (paste it over the shell,
or `scp`). Then check, from this host, that a fully verified TLS connection works to the host and
user you will put in `DATABASE_URL`, and that `uuid-ossp` resolves. If this fails, the server's
migration step will fail the same way.

```bash
docker run --rm -it -v ~/supabase-ca.pem:/ca.pem:ro postgres:17-alpine psql "host=<host> port=5432 dbname=postgres user=<user> sslmode=verify-full sslrootcert=/ca.pem" -c 'select version(), uuid_generate_v4()'
```

`<host>` and `<user>` are the pooler's (`aws-…-<region>.pooler.supabase.com`,
`postgres.<project ref>`) or the direct connection's (3.3). A timeout or `Network is unreachable`
on `db.<project ref>.supabase.co` is the IPv6-only direct host: use the session pooler. A timeout
on the pooler is usually *Network Restrictions* not yet allowing the Elastic IP.

## 6. Configure `docker/.env`

```bash
cp docker/.env.example docker/.env && chmod 600 docker/.env
```

Fill it in. The file's own comments explain each key; the list below covers the ones that depend
on your cloud and your domain.

**Quote secrets.** Compose parses this file, so wrap any value that may contain `$` or ` #`
(passwords, secrets, `DATABASE_URL`) in single quotes. Unquoted, `pa$word` silently becomes `pa`.

### 6.1 Database

```ini
DATABASE_URL='postgresql://<user>:<password>@<host>:5432/postgres'
```

The same host and user as step 5.1: on the session pooler, `postgres.<project ref>` at
`aws-…-<region>.pooler.supabase.com`.

Percent-encode `@`, `:`, `/`, `?` and `#` inside the password (`@` is `%40`). Do not add
`sslmode` or any other TLS parameter; boot refuses them.

Append the CA bundle as one line with `\n` escapes (this keeps the literal backslashes the server
expects):

```bash
printf "DB_SSL_CA='%s'\n" "$(awk 'NF {printf "%s\\n", $0}' ~/supabase-ca.pem)" >> docker/.env
```

**A database role for the server (recommended; SEC129, [`docs/security.md`](docs/security.md) §7).**
With `DATABASE_URL` as the project's `postgres` user, the running server can alter or drop any
table, so a flaw in it reaches the schema. Give it a role that reads and writes rows only, and let
the migrations alone run as `postgres`. Both settings are optional: with only `DATABASE_URL` set,
everything runs as that role, as before.

1. Apply this release's migrations first (start the stack once, or step 12's deploy), so the
   tables exist. Then, in the SQL editor (it runs as `postgres`), once, with a password of your own:

   ```sql
   -- Rows only, on every table and sequence there is now ...
   create role magick_app login password '<a long random password>';
   grant connect on database postgres to magick_app;
   grant usage on schema public to magick_app;
   grant select, insert, update, delete on all tables in schema public to magick_app;
   grant usage, select, update on all sequences in schema public to magick_app;
   -- ... and on what later migrations create (they run as postgres).
   alter default privileges in schema public grant select, insert, update, delete on tables to magick_app;
   alter default privileges in schema public grant usage, select, update on sequences to magick_app;
   -- The audit log's monthly partitions: the server creates the coming months' and drops aged ones,
   -- which needs it to own the two audit tables. postgres stays a member, so migrations can still
   -- alter them.
   grant create on schema public to magick_app;
   grant magick_app to postgres;
   do $$
   declare t regclass;
   begin
     for t in
       select c.oid::regclass from pg_class c
       where c.relnamespace = 'public'::regnamespace
         and (c.relname in ('audit_logs', 'platform_audit_log')
              or c.oid in (select inhrelid from pg_inherits
                           where inhparent in ('public.audit_logs'::regclass, 'public.platform_audit_log'::regclass)))
     loop
       execute format('alter table %s owner to magick_app', t);
     end loop;
   end $$;
   ```

2. In `docker/.env`, move the `postgres` URL to `DATABASE_MIGRATION_URL` and point `DATABASE_URL`
   at the new role (on the session pooler its user is `magick_app.<project ref>`):

   ```ini
   DATABASE_MIGRATION_URL='postgresql://postgres.<project ref>:<password>@<pooler host>:5432/postgres'
   DATABASE_URL='postgresql://magick_app.<project ref>:<its password>@<pooler host>:5432/postgres'
   ```

3. Recreate the server. The entrypoint runs the migrations as `DATABASE_MIGRATION_URL`, then starts
   the server without it in its environment. Check `/readyz`, place a test call, and look for
   `permission denied` in the log; a table a migration created *before* step 1's `alter default
   privileges` needs the `grant ... on all tables` line run again.

What it leaves: the role can still create new tables in `public` (the audit partitions need it)
and can delete the audit rows it owns. It cannot alter, drop or truncate any other table. To go
back, set `DATABASE_URL` to the `postgres` URL again and remove `DATABASE_MIGRATION_URL`.

### 6.2 Domain-dependent values

These must all name the same public origin (with the API on its own host, step 7.3 says which
name each one takes):

```ini
CONSOLE_BASE_URL=https://agency.example.com
VOICELINK_WEBHOOK_BASE_URL=https://agency.example.com/api/v1/webhooks/voicelink
TRUST_PROXY_HOPS=2
```

- `CONSOLE_BASE_URL` goes into invite links.
- `VOICELINK_WEBHOOK_BASE_URL` must keep the `/api/v1/webhooks/voicelink` path. A bare origin
  makes every call-status webhook 404, and calls never move past "dialing" in the console.
- Only if a tenant will dial on its own Plivo account (step 8.6):
  `PLIVO_WEBHOOK_BASE_URL=https://agency.example.com/api/v1/webhooks/plivo`, on the same name and
  keeping its path.
- Only if calls will go on Twilio, the service's account or a tenant's (step 8.9):
  `TWILIO_WEBHOOK_BASE_URL=https://agency.example.com/api/v1/webhooks/twilio`, likewise.
- Leave `CONSOLE_BIND` and `SUPER_ADMIN_BIND` unset (loopback) for the Caddy setup.

### 6.3 Everything else

| Keys | Value |
|---|---|
| `FIREBASE_PROJECT_ID` | Your Firebase project id. Must match `VITE_FIREBASE_PROJECT_ID` |
| `VITE_FIREBASE_*` | From Firebase *Project settings → Your apps → Web app → Config*. Keep `VITE_FIREBASE_AUTH_DOMAIN` as `<project>.firebaseapp.com`. These are baked into the console at build time and are public by design. `VITE_FIREBASE_APPCHECK_SITE_KEY` is optional: the reCAPTCHA Enterprise site key of the web app in Firebase App Check. Without it the console sends no App Check token |
| `TELEPHONY_ENABLED_PROVIDERS`, `VOICELINK_BASE_URL`, `VOICELINK_USERNAME`, `VOICELINK_PASSWORD` | From VoiceLink |
| `SUPER_ADMIN_JWT_SECRET`, `RECORDING_URL_SIGNING_SECRET` | Two different random strings: `openssl rand -base64 48`. A super-admin secret under 32 characters logs an error at every boot (under 16 the server does not start) |
| `TELEPHONY_CREDENTIAL_KEYS`, `TELEPHONY_CREDENTIAL_ACTIVE_KEY` | `v1:<openssl rand -base64 32>` and `v1`. Required unless `TELEPHONY_CREDENTIAL_KMS_KEY_ID` is set (8.6): super-admin two-step sign-in seals each admin's authenticator secret with the credential key, and without one no super-admin can sign in (docs/security.md SEC52, SEC53). The same key seals tenants' carrier accounts (8.6). Back it up apart from the database |
| `AUDIT_NUMBER_HASH_SECRET` | A third random string, `openssl rand -base64 48`. Required: the server refuses to start in production without it (docs/security.md SEC102). Never change it afterwards |
| `AGENCY_RETENTION_DAYS`, `RETENTION_PURGE_DRY_RUN` | Leave unset for 180 days. On a deployment that already holds older data, set `RETENTION_PURGE_DRY_RUN=true` for the first run (`docs/operations.md` "Retention purge") |
| `MAILJET_API_KEY`, `MAILJET_API_SECRET`, `MAILJET_FROM_EMAIL`, `MAILJET_FROM_NAME` | From Mailjet; the sender must be on the domain verified in 4.2 |
| `S3_AUDIO_BUCKET`, `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | The four lines from step 3.4 |
| Analysis, PostHog, OpenTelemetry | Optional; see the comments in the file and `apps/server/.env.example` |
| `MOBILE_*` | Optional, only with the mobile app; see 8.5 |
| `PUSH_*` | Optional, only to ring away agents' phones for inbound calls; see 8.7 |

`NODE_ENV`, `PORT` and `REDIS_URL` are set by the compose file. Do not set them here.

### 6.4 Reports (optional, with step 3.5)

| Keys | Value |
|---|---|
| `AGENCY_REPORTS_RENDERER` | `sqs` (the default, `inline`, renders in the server process and needs the renderer and Chromium there, neither of which the production image carries; it is for development) |
| `AGENCY_REPORTS_SQS_QUEUE_URL` | The `report-jobs` queue URL from step 3.5 |
| `AGENCY_REPORTS_CALLBACK_SECRET` | The line `reports_callback_secret_env_command` prints, quoted, from SSM: the value the Lambda signs with. Never make one up; Terraform generates it |
| `AGENCY_REPORTS_RENDER_TIMEOUT_MS` | `900000` (the default). At least the `report-jobs` queue's visibility timeout plus the function's timeout (600 + 300 s), so an SQS redelivery finishes while the server still waits for it; set it through `reports_render_timeout_seconds` in the tfvars, which refuses a smaller value |
| `AGENCY_REPORTS_CALLBACK_BASE_URL` | The server's public base URL, e.g. `https://agency.example.com` (with the API on its own host, that host). The Lambda posts the rendered result to it over the internet |

All but the base URL come from the two commands in step 3.5. The server's S3 key needs no
change; Terraform has added `sqs:SendMessage` on the queue to its policy. The other reports
settings have defaults ([`docs/reports.md`](docs/reports.md), "Config"). Reports stay hidden until
the `agency_reports_enabled` flag is on for a tenant. The first-time walkthrough, with the checks
to run after: [`REPORTS_SETUP.md`](REPORTS_SETUP.md).

## 7. Start the stack and put TLS in front

### 7.1 Build and start

```bash
docker compose -f docker/docker-compose.prod.yml up -d --build
```

The first build takes several minutes. Then watch the server's first boot:

```bash
docker compose -f docker/docker-compose.prod.yml logs -f server
```

Expect, in this order: `MIGRATION 0001_baseline (UP)`, `migrations complete`, `S3 client
initialized` and `magick-agency v<version> listening`. Later boots log `No migrations to run!` instead of the
migration line. If the container exits, the reason is the last thing in the log (section 13).

Check from the VM that nginx reaches the server:

```bash
curl -s http://127.0.0.1:8080/readyz
```

### 7.2 Caddy as the TLS terminator

Replace `/etc/caddy/Caddyfile` with:

```caddy
agency.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

```bash
sudo systemctl reload caddy
```

Caddy gets a Let's Encrypt certificate for the domain, renews it on its own, redirects http to
https, and passes WebSocket upgrades, long-lived connections and large uploads through unchanged,
so nothing else needs tuning. It needs ports 80 and 443 open and the DNS record from step 4
resolving to this host. Follow its log while it fetches the certificate:

```bash
sudo journalctl -u caddy -f
```

Wait for `certificate obtained successfully`, then Ctrl+C: that stops only the log, and Caddy keeps
running (`systemctl is-active caddy` prints `active`). A `stapling OCSP` warning right after it
(`no OCSP server specified in certificate`) is expected: Let's Encrypt no longer puts an OCSP
address in its certificates, so there is nothing to staple, and browsers check revocation another
way. It shows again at every renewal; ignore it.

The chain is now client → Caddy → nginx → server, which is what `TRUST_PROXY_HOPS=2` describes.

Caddy forwards `X-Forwarded-Proto: https`, and nginx answers with the browser security headers,
HSTS (`max-age=31536000`, this name only) among them (`docs/security.md` SEC60–SEC64). Leave HSTS
to nginx; if a load balancer in front sets its own, give it the same value. Check:

```bash
curl -sI https://agency.example.com/login | grep -iE 'strict-transport|content-security|x-frame'
```

### 7.3 Optional: the API on its own host

By default the console calls the API on its own origin (`agency.example.com/auth/...`), and nginx
proxies the API paths. You can instead give each part its own name, which keeps the bare domain
free for a marketing site (decision B27):

| Name | What it serves | Caddy sends it to |
|---|---|---|
| `app.example.com` | the console | `127.0.0.1:8080` |
| `api.example.com` | the API the console calls, the mobile app, VoiceLink's webhooks and media socket | `127.0.0.1:8080` |
| `admin.example.com` | the super-admin UI and its API (step 8.4) | `127.0.0.1:8081` |

The app and API names go to the same nginx block, so `TRUST_PROXY_HOPS=2` does not change. The
super-admin keeps calling its own origin: only nginx's :8081 block proxies `/super-admin`.

1. Add `A` records for `app` and `api` (and `admin`, step 8.4) pointing at the Elastic IP.
2. Give each name a site block in `/etc/caddy/Caddyfile`:

   ```caddy
   app.example.com {
   	reverse_proxy 127.0.0.1:8080
   }

   api.example.com {
   	reverse_proxy 127.0.0.1:8080
   }
   ```

3. In `docker/.env`:

   ```ini
   CONSOLE_API_BASE_URL=https://api.example.com
   CORS_ALLOWED_ORIGINS=https://app.example.com
   CONSOLE_BASE_URL=https://app.example.com
   VOICELINK_WEBHOOK_BASE_URL=https://api.example.com/api/v1/webhooks/voicelink
   # only with Plivo (step 8.6):
   # PLIVO_WEBHOOK_BASE_URL=https://api.example.com/api/v1/webhooks/plivo
   # only with Twilio (step 8.9):
   # TWILIO_WEBHOOK_BASE_URL=https://api.example.com/api/v1/webhooks/twilio
   ```

   - `CONSOLE_API_BASE_URL` is a build arg of the `web` image: the API's origin, with no path and
     no trailing slash. Only the console build gets it.
   - `CORS_ALLOWED_ORIGINS` lists every origin the console is served from, comma separated. If an
     old console name still serves it, list that one too, or the console on that name cannot reach
     the API. Bare origins only; the server refuses a path, a query, a trailing slash or `*` at
     boot. Any other origin gets no CORS answer at all (its preflight is a 404).
   - `CONSOLE_BASE_URL` is the app name (invite links, and the mobile app's invite links, open there).

4. Reload Caddy first, so the new names have certificates before the console starts calling the
   API name. Wait for `certificate obtained successfully` for each new name (step 7.2):

   ```bash
   sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
   ```

   ```bash
   sudo systemctl reload caddy
   ```

   Then rebuild `web` and restart `server` with the new values:

   ```bash
   docker compose -f docker/docker-compose.prod.yml up -d --build
   ```

   The build stops with `CONSOLE_API_BASE_URL must be …` if the value has a path, a trailing slash
   or is not `https://` (plain `http://` only for `localhost`). The console's Content-Security-Policy
   picks the API name up from the same value (https and wss), so there is nothing else to allow.

5. The rest that follows the console's new name:
   - Firebase: add `app.example.com` to the authorised domains (step 8.1). If the Web API key has
     HTTP-referrer restrictions in Google Cloud (*APIs & Services → Credentials*), add the name
     there too. Sign-in is per origin, so agents sign in once more on the new name.
   - Mobile app: point `API_ORIGIN` at `https://api.example.com` (`apps/mobile/env/`). Invite links
     now open on `app.example.com`, so the app's link host must be that name too: `appLinkHost` in
     `apps/mobile/android/app/build.gradle.kts` and `applinks:` in
     `apps/mobile/ios/Runner/Runner.entitlements` (step 8.5 checks the `.well-known` files on it).
     Until the app is rebuilt with it, invite links open in the browser instead of the app.

In step 9, use `app.example.com` where it says `agency.example.com` for the invite link, and
`api.example.com` for `/healthz`, `/readyz` and the webhook check. Then check the CORS answer from
your laptop. A line naming the app's origin is right; no `access-control-allow-origin` line means
`CORS_ALLOWED_ORIGINS` does not list it:

```bash
curl -si -X OPTIONS https://api.example.com/auth/me -H 'Origin: https://app.example.com' -H 'Access-Control-Request-Method: GET' | grep -i '^access-control-allow-origin'
```

## 8. Wire up the vendors and the first admin

### 8.1 Firebase: authorise the domain

In Firebase, go to *Authentication → Settings → Authorized domains → Add domain* and add
`agency.example.com`. Without it, console sign-in fails with `auth/unauthorized-domain`. Check that
Email/Password and Google are enabled under *Sign-in method*.

### 8.2 VoiceLink

The server sends VoiceLink the webhook base with each call, so there is usually nothing to set on
their side beyond your account and numbers. Two things to confirm with them:

- the host their recordings are delivered from. If it is not `recording.app.voicelink.co.in`, set
  `VOICELINK_RECORDING_HOSTS` (see `docs/operations.md`, "Recordings"), then rebuild `web` as well
  as restarting `server`: the console's Content-Security-Policy lets recordings play only from
  those hosts, and it is written at the web image's build (`docs/security.md` SEC63);
- whether your account allow-lists API callers by IP. If it does, give them the Elastic IP.

Add the numbers to the super-admin's number inventory once you can log in (next step).

### 8.3 First super-admin

No admin is seeded. Create the first one inside the server container:

```bash
docker compose -f docker/docker-compose.prod.yml exec -e SUPER_ADMIN_PASSWORD='<a strong password>' server node dist/create-super-admin.js --email you@example.com --name "Your Name"
```

Add `--system` if this admin should never be removable. The password must be at least 12
characters.

Sign in (next step). The first sign-in sets up two-step sign-in: scan the QR code with an
authenticator app on your phone (Google Authenticator, Microsoft Authenticator, 1Password or
similar), type its code, then save the ten recovery codes it shows once. Every later sign-in asks
for the password and a code (docs/security.md §3). Every admin you add sets it up the same way.

**An admin who lost their phone and their recovery codes.** Another admin resets their two-step
sign-in on the Admins page (shield icon; it asks for that admin's own password). If no admin can
sign in, reset it on the server (it is audited, and ends every session of that admin):

```bash
docker compose -f docker/docker-compose.prod.yml exec server node dist/create-super-admin.js --reset-mfa --email you@example.com
```

They set it up again at their next sign-in, with new recovery codes. Check that it is really them
before you reset it.

### 8.4 Reaching the super-admin UI

It listens on the VM's loopback only. Reach it through a tunnel, or publish it on its own domain.

**Tunnel.** From your laptop, over SSH:

```bash
ssh -N -L 8081:127.0.0.1:8081 ubuntu@203.0.113.10
```

or, with no SSH port open, over Session Manager (needs the AWS CLI's Session Manager plugin; run
it from `aws/terraform`):

```bash
aws ssm start-session --target "$(terraform output -raw server_instance_id)" --document-name AWS-StartPortForwardingSession --parameters 'portNumber=8081,localPortNumber=8081'
```

Then browse to `http://localhost:8081`. The tunnel encrypts the traffic, and nginx's :8081 block
records your real address for the login rate limit. A VPN (Tailscale, WireGuard, a corporate VPN)
that reaches `127.0.0.1:8081` or a private bind works the same way.

**Its own domain through Caddy (`admin.example.com`).** Nothing in the server or `docker/.env`
changes: the UI calls its API on its own origin, and nginx's :8081 block already proxies it.

1. Add an `A` record for the name pointing at the Elastic IP, as in step 4.1, and wait until
   `dig +short admin.example.com` prints it.
2. Add a site block to `/etc/caddy/Caddyfile`, next to the console's, allow-listed to your
   admins' addresses (space-separate several CIDRs). Never publish it without the allow-list
   (docs/security.md SEC51): use the tunnel or a VPN for an admin whose address changes.

   ```caddy
   admin.example.com {
   	@outside not remote_ip 198.51.100.7/32
   	respond @outside 403
   	reverse_proxy 127.0.0.1:8081
   }
   ```

3. Check and reload, then watch for `certificate obtained successfully` for the new name (the
   allow-list does not block Let's Encrypt: Caddy answers its challenge first):

   ```bash
   sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
   ```

   ```bash
   sudo systemctl reload caddy
   ```

The security group needs no change; 80 and 443 are already open.

What publishing it costs:

- **One shared login bucket.** The :8081 block overwrites `X-Forwarded-For` with the address it
  sees, which is now Caddy's. Every super-admin request looks like it comes from one address, so
  the 5-per-minute login limit is one bucket for all admins, and any IP the server records for
  super-admin actions is Caddy's.
- **Keep the allow-list current.** An admin whose address changes gets a 403 until it is updated
  (see Troubleshooting); the tunnel still works meanwhile.
- **Not Caddy's `basic_auth`** as a substitute for the allow-list: the UI sends its own
  `Authorization: Bearer` header on every API call, so a basic-auth gate rejects them after login.

### 8.5 The mobile app (optional)

Skip this until the agent app is published. Two things on the server side, both in `docker/.env`:

1. **Version gate** (served by the server at `GET /client-config`, public). `MOBILE_MIN_SUPPORTED_VERSION`
   is the oldest app allowed to run (older ones block on an update screen) and
   `MOBILE_LATEST_VERSION` the newest released; both `MAJOR.MINOR.PATCH`, the minimum never newer
   than the latest (the server refuses to boot otherwise). `MOBILE_IOS_STORE_URL` and
   `MOBILE_ANDROID_STORE_URL` are the https store pages the update screen opens. Restart `server`
   after a change. Beside it, `POST /client-config/uplink-probe` is the app's pre-flight
   upload-speed check (signed in, 64 KiB at most, 6 a minute per agent); it needs no setting, but
   the TLS terminator must not buffer or cap request bodies below 64 KiB on that path.
2. **Invite links that open the app** (served by nginx at `/.well-known/…`, written when `web`
   starts). Without them an agent's invite link still works, in the browser.
   - iOS: `MOBILE_IOS_APP_IDS=<TEAMID>.com.magickagency.agent` (the Apple Developer team ID, 10
     characters, then the bundle id; comma-separate several). The app's Associated Domains
     entitlement must list `applinks:agency.example.com` (the console's name: `app.example.com`
     with the API on its own host, step 7.3).
   - Android: `MOBILE_ANDROID_CERT_SHA256` = the SHA-256 fingerprint of the **app signing key** from
     Play Console → *Test and release* → *App integrity* → *App signing* (not the upload key: Play
     re-signs the app). Comma-separate several. `MOBILE_ANDROID_PACKAGE` only if the package is not
     `com.magickagency.agent`.
   - Apply with `docker compose -f docker/docker-compose.prod.yml up -d web` (no rebuild), then:

   ```bash
   curl -si https://agency.example.com/.well-known/apple-app-site-association   # 200, application/json
   curl -si https://agency.example.com/.well-known/assetlinks.json              # 200, application/json
   docker compose -f docker/docker-compose.prod.yml logs web | grep mobile-app-links
   ```

   A 404 means the variable is unset or did not validate; the log line says which. The TLS
   terminator must pass these paths through unchanged: no redirect, no auth.

### 8.6 Plivo on a tenant's own account (optional)

Skip this unless a tenant will dial on its own Plivo account (decisions B18–B22). No Plivo
account goes in `docker/.env`: super-admins add each tenant's in the super-admin console, sealed
under the master keyring you set in 6.3 (`TELEPHONY_CREDENTIAL_KEYS`, which super-admin sign-in
needs too). In `docker/.env`:

```ini
PLIVO_WEBHOOK_BASE_URL=https://agency.example.com/api/v1/webhooks/plivo
```

- Back the keyring up apart from the database: losing it makes every stored credential unreadable,
  and storing it with the database backups defeats the sealing.
- Better, keep the master key in AWS KMS instead (SEC128): `TELEPHONY_CREDENTIAL_KMS_KEY_ID` with
  the key `aws/terraform` makes (`enable_credential_kms_key`), so `docker/.env` no longer holds a
  key that opens the database's secrets. On a new deployment set it instead of the two keyring
  lines; on a running one, follow `docs/operations.md`, "Moving the credential key to KMS".
- `PLIVO_WEBHOOK_BASE_URL` is the public https origin plus `/api/v1/webhooks/plivo` (the API name
  with step 7.3). Plivo fetches each call's answer XML and posts its callbacks there, and opens the
  media socket on that host (under the same path prefix, if any). It must be an absolute `https:`
  URL with no query or fragment, or the server does not start. Unset, Plivo accounts are not
  offered for campaigns, a campaign pinned to one cannot start or resume (409 `carrier_not_ready`),
  and any Plivo dial is refused before anything is sent (`CARRIER_DIAL_NOT_SENT`).
- `PLIVO_CALLS_PER_SECOND` (default 2, Plivo's account default) and the other `PLIVO_*` timings:
  `docs/operations.md`, "Key settings and defaults". A number setting left blank
  (`PLIVO_CALLS_PER_SECOND=`) takes its default.

Recreate the server, then follow `docs/operations.md`, "Enabling Plivo for a tenant" (add the
credential, sync its numbers, the concurrency allocation, the campaign's carrier).

**Inbound calls on Plivo numbers** (optional; [`docs/inbound.md`](docs/inbound.md)). Before the
first credential gets inbound enabled:

- **`MEDIA_WORKERS=0`.** Inbound callers are put through to agents only in one process (decision
  IB8). With media workers on, calls are still answered, but nobody is ever connected and every
  caller to an open route is told "we'll call you back". The server warns at boot, the super-admin
  credential page says "Calls can't be put through to agents", and `agy-inbound-connect-unavailable`
  fires as a critical. Keep it at 0 for as long as any credential has inbound enabled.
- **Host the fallback answer XML off this deployment** and set
  `PLIVO_INBOUND_FALLBACK_ANSWER_URL` to it. Plivo fetches it (with GET) when our answer URL fails
  or this deployment is down; without it the fallback is our own route, which is down with us, so
  callers hear nothing useful during an outage or a deploy. Any `https:` static host that does not
  depend on this deployment will do (an S3 bucket behind CloudFront, a CDN), answering `GET` with
  `Content-Type: application/xml` and exactly:

  ```xml
  <Response>
    <Speak voice="WOMAN" language="en-GB">Thank you for calling. All our lines are busy at the moment. Please try again shortly. Goodbye.</Speak>
    <Hangup/>
  </Response>
  ```

  These are our standard busy message's words in the voice the server's own spoken messages use
  (`AGENCY_INBOUND_STANDARD_WORDS.busy`, `PLIVO_INBOUND_BUSY_XML`), so a caller during an outage
  hears the same British voice as any other time. Not the closed message: "we're closed" is false
  during opening hours. It must not promise a callback: a call the fallback answers never reaches
  us, so it leaves no Missed row. Check it from outside with `curl -si <url>` (200, the XML, that content type). The
  URL must be an absolute `https:` URL with no fragment, or the server does not start. In
  production the server warns at boot while inbound is enabled without it. After setting or
  changing it, **Re-point** every credential with inbound enabled (the Application keeps the URL it
  was given until then).

Then set inbound up per tenant with `docs/operations.md`, "Setting up inbound calls for a tenant".

### 8.7 Ringing away agents' phones for inbound calls (optional)

Mode B ([`docs/inbound.md`](docs/inbound.md) §6.1): an agent who opts in on the app has their phone
rung for an inbound caller while they are away from the app. It needs inbound calls set up first
(8.6, `MEDIA_WORKERS=0` included) and an Android build of the app with the Firebase defines
(`apps/mobile/dev-setup.md`). iOS is not built yet; its keys are accepted but no iPhone registers.

1. **The FCM credential** (Android). Firebase console › the app's project (the one whose
   `FIREBASE_PROJECT_ID` the server and the app use) › Project settings › Service accounts ›
   Generate new private key. In `docker/.env`, its base64 on one line:

   ```ini
   PUSH_FCM_SERVICE_ACCOUNT_JSON_B64=<base64 -w0 key.json>
   ```

   Keep the JSON file out of the repository and out of the host's shell history; rotate it by
   generating a new key, replacing the value and recreating `server`, then deleting the old key in
   the console.
2. **The APNs key** (iOS, only once the app rings on iOS). An APNs auth key (`.p8`) from the Apple
   Developer account (Keys), then all five:

   ```ini
   PUSH_APNS_KEY_P8_B64=<base64 -w0 AuthKey_XXXXXXXXXX.p8>
   PUSH_APNS_KEY_ID=XXXXXXXXXX
   PUSH_APNS_TEAM_ID=YYYYYYYYYY
   PUSH_APNS_BUNDLE_ID=com.magickagency.agent
   PUSH_APNS_ENV=production
   ```

   `PUSH_APNS_ENV` must match the builds that register: `production` for TestFlight and the App
   Store, `sandbox` only for a deployment that serves debug builds. A mismatch is refused
   `BadDeviceToken` by Apple, which revokes each device and ends its agent's ringing.
3. **Egress** to `oauth2.googleapis.com` and `fcm.googleapis.com` (and for iOS
   `api.push.apple.com`, or `api.sandbox.push.apple.com` with `sandbox`), all on 443 (3.1).
4. **Recreate `server`** and check the boot log:

   ```bash
   docker compose -f docker/docker-compose.prod.yml logs server | grep -i "push senders"
   ```

   `Push senders configured` with `android: true` (and `ios: true` with the APNs keys). A key that
   does not parse stops the server at boot, naming the variable, never its value.
5. **The Play Console declaration.** The app uses `USE_FULL_SCREEN_INTENT` so a ring fills the
   locked screen; on Android 14 and later Play grants it only to calling and alarm apps that
   declare it (Play Console › App content › Full-screen intent). Without it a ring cannot fill the
   locked screen (what the phone shows instead is untested), and the app's checklist reports
   "Full-screen calls". Not filed yet.
6. **Turn it on per account** with the flag `agency_inbound_ring_enabled` (beside
   `agency_inbound_enabled`), then follow `docs/operations.md`, "Setting up inbound calls for a
   tenant", step 6. `AGENCY_AWAY_RING_MAX_MS` (default 4 h) bounds one absence.

### 8.8 Live call listening (optional)

Supervisors listening in to live calls from the console ([`docs/listening.md`](docs/listening.md)).
No infrastructure of its own: the listener socket rides `/proxy` like the station's, which
`docker/nginx.conf` already upgrades, and the tap runs in the server. It stays off until a
super-admin turns the consent flag `agency_live_listen_enabled` on for a tenant or an account,
through `docs/operations.md`, "Enabling live call listening for a tenant" (the checklist, the
inbound notice's routes included). Never set `FF_AGENCY_LIVE_LISTEN=true` in production: it turns
listening on for every tenant with no reason and no audit row (dev and staging only; boot warns
while it is set).

### 8.9 Twilio (optional)

Skip this unless calls will go on Twilio ([`docs/twilio.md`](docs/twilio.md)): on the service's own
Twilio account, on tenants' own Twilio accounts, or both. **Set `TWILIO_WEBHOOK_BASE_URL` in
production only after the staging check has passed** (`docs/operations.md`, "Twilio: the staging
check", TW30). A release carrying migration `0095_twilio_active.sql` may go to production before
that: while the base is unset, every Twilio dial is refused before anything is sent, no Twilio
account (the service's or a tenant's) is offered for campaigns or started, and enabling inbound on a
Twilio credential is refused. In `docker/.env`:

```ini
TWILIO_WEBHOOK_BASE_URL=https://agency.example.com/api/v1/webhooks/twilio
# the service's own Twilio account (optional; both or neither):
# TWILIO_ACCOUNT_SID=AC<32 lowercase hex>
# TWILIO_AUTH_TOKEN=<32 lowercase hex>
# tenants' own Twilio accounts are sealed with the keyring set in 6.3 (TELEPHONY_CREDENTIAL_KEYS)
```

- `TWILIO_WEBHOOK_BASE_URL` is the public https origin plus `/api/v1/webhooks/twilio` (the API name
  with step 7.3), no query or fragment, or the server does not start. Twilio fetches each call's
  TwiML and posts its callbacks there, signing each over the URL exactly as written, and opens the
  media socket on that host. Unset, every Twilio dial is refused before anything is sent.
- The media socket's token is in its URL path (`…/pstn-stream/<token>/…`). Our logs redact it; if a
  load balancer or proxy in front of Caddy or nginx logs request paths (step 10), switch that off
  for `/api/v1/webrtc-call/`.
- `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` (Twilio console → Account info; a subaccount is
  better than the main account): both set or both unset, or the server does not start. Unset, the
  service's Twilio account is not offered on campaigns. With `TELEPHONY_ENABLED_PROVIDERS` naming
  `twilio`, the pair and the base are required.
- `TWILIO_CALLS_PER_SECOND` (default 1, Twilio's account default) and the other `TWILIO_*`
  settings: `docs/operations.md`, "Key settings and defaults". A number setting left blank
  (`TWILIO_CALLS_PER_SECOND=`) takes its default.
- Egress to `api.twilio.com` on 443 (3.1).

Recreate the server, then follow `docs/operations.md`, "Enabling Twilio".

**Inbound calls on Twilio numbers** (optional, tenants' own accounts only). As 8.6's inbound part:
`MEDIA_WORKERS=0`, and host the fallback TwiML off this deployment, then set
`TWILIO_INBOUND_FALLBACK_URL` to it (empty or an absolute `https:` URL with no fragment, or the
server does not start). Twilio fetches it with GET when our answer URL fails. Answer `GET` with
`Content-Type: text/xml` and:

```xml
<Response>
  <Say language="en-GB">Thank you for calling. All our lines are busy at the moment. Please try again shortly. Goodbye.</Say>
  <Hangup/>
</Response>
```

The same busy words as Plivo's file, in the language the server's own Twilio messages use. Check it
with `curl -si <url>`. In production the server warns at boot while a Twilio credential has inbound
enabled without it ("no TWILIO_INBOUND_FALLBACK_URL"). After setting or changing it, **Re-point**
every Twilio credential with inbound enabled.

### 8.10 Agents who sign in with a mobile number (optional)

Skip this unless agents without an email address will use the service
([`docs/mobile-number-sign-in.md`](docs/mobile-number-sign-in.md)). Firebase sends the SMS and checks
the code; the server only reads the number from the sign-in. Do the Firebase steps first and the
switch last. Do it all on a staging Firebase project before production's.

1. **Billing.** Put the project on the Blaze (pay as you go) plan: Firebase sends verification SMS on
   that plan only, and charges for each. Set a budget alert.
2. **The provider.** *Authentication → Sign-in method*: enable **Phone**.
3. **The SMS region policy.** *Authentication → Settings → SMS region policy*: choose **Allow** and
   list only the countries in `PHONE_SIGN_IN_CALLING_CODES` (India for `91`). A new project allows no
   country, so without this no SMS is sent; a policy wider than you need invites paid SMS abuse. A
   calling code can cover more than one country (`1` is the USA, Canada and others): list those you
   mean.
4. **The console's domain.** Already done in 8.1. Firebase does not accept `localhost` for phone
   sign-in, so try it on a deployed console.
5. **Android.** *Project settings → General → Your apps*: add the **SHA-256** fingerprint of the
   certificate that signs each build people install, and its **SHA-1** too: a phone that Play
   Integrity does not vouch for, which is every phone with an APK installed outside the Play Store,
   goes through Firebase's reCAPTCHA page instead, and that needs the SHA-1. It also needs the app's
   API key (*Google Cloud → Credentials*) to be unrestricted by website, or to allow
   `<project id>.firebaseapp.com`. For an app from the Play Store that is the *app signing key* (8.5), not the upload key;
   a staging APK has its own package and key (`docs/mobile.md`, "The release APK").
6. **iOS.** *Project settings → Cloud Messaging*: upload the team's APNs authentication key (`.p8`)
   with its key id and team id. Firebase proves the app with a silent push and falls back to a
   reCAPTCHA page when it cannot send one. This is Firebase's own copy: `PUSH_APNS_*` (8.7) does not
   cover it. Build the app with `GOOGLE_IOS_CLIENT_ID` set to this project's iOS OAuth client id, and
   put its reversed form in `ios/Runner/Info.plist` (`CFBundleURLTypes`). With no client id the app
   does not offer mobile number sign-in; with one whose scheme is not in `Info.plist`, or is another
   project's, Firebase stops the app at "Send code".
7. **App Check.** *App Check → Apps*: register the console, the Android app and the iOS app. Leave
   Authentication **unenforced**. The console sends a token only when it is built with
   `VITE_FIREBASE_APPCHECK_SITE_KEY` (6.3); sign in by SMS on staging with that key set before you
   build production with it, since both App Check and the SMS step use reCAPTCHA. The app sends one
   only when it is built with `"APP_CHECK": "true"` (`docs/mobile.md`, "Mobile number sign-in").
   Android uses Play Integrity, which by default gives no token to an APK installed outside the Play
   Store; iOS uses DeviceCheck, which needs its own key uploaded on the same page.

   > **Do not enforce App Check for Authentication until every client in use sends its token.**
   > Enforced, Firebase refuses every sign-in without one, by email address and Google as well as by
   > number, so an older app or console locks its people out. Watch the request metrics first. Enforce
   > only when nearly all requests are verified and `MOBILE_MIN_SUPPORTED_VERSION` (8.5) is a version
   > that sends the token. The change can take up to 15 minutes to apply.

8. **The new version, before the switch.** Deploy the server and the web apps of this release, give
   agents the new app, then set `MOBILE_MIN_SUPPORTED_VERSION` (8.5) to the first version that signs
   in by number: an older app opens an invitation link and says only that it cannot be read. Ask
   supervisors to reload the console: a tab left open on the older one cannot show a team member who
   has no email address.
9. **The switch, last.** In `docker/.env`, then recreate the server:

   ```ini
   PHONE_SIGN_IN_ENABLED=true
   PHONE_SIGN_IN_CALLING_CODES=91
   ```

   `curl -s https://agency.example.com/client-config` then shows `phone_sign_in` with
   `"enabled":true`. The limits (`PHONE_SIGN_IN_INVITES_PER_DAY`, `PHONE_SIGN_IN_PAUSE_AFTER_DAYS`)
   are in `docs/operations.md`, "Key settings and defaults".

To stop: set `PHONE_SIGN_IN_ENABLED=false` and recreate the server. Nobody new is invited by number
and the apps hide the option. **This also locks out the agents who already use a number**, each when
their current sign-in ends (within 6 hours on the console), so first invite those who must go on
working by email address.

**Going back to a release from before this one** (`0121_mobile_number_sign_in.sql`) needs no
`migrate:down`, and none should be run. But the older server knows nothing of invitations to a
number: it lets **any** sign-in accept an agent's invitation, so whoever holds a forwarded link could
take the seat. Before you start the older image, close the open ones:

```sql
UPDATE membership_invites SET revoked_at = now()
WHERE phone_e164 IS NOT NULL AND claimed_at IS NULL AND revoked_at IS NULL;
```

It also neither pauses a number that has gone unproved (MN12) nor keeps a former holder out (MN18),
and its pages expect an email address on everybody. So treat it as a short stop: agents who have only
a number should not work on it. After rolling forward again, use *New invitation link* on Team for the
invitations you closed.

**Trying it on staging without an SMS.** *Authentication → Sign-in method → Phone → Phone numbers for
testing*: add a number and a six-digit code of your own (up to 10). Firebase sends no SMS to it,
charges nothing and accepts that code. The server still checks the number, so it must be a valid
mobile number of an allowed calling code: use one your team owns. Then invite that number from
*Team*, open the link and enter the code. Keep test numbers out of the production project: whoever
knows the number and the code can sign in as that person. This proves steps 2, 8
and 9. It proves nothing about the region policy, SMS delivery, the fingerprints or the APNs key, so
also try one real number on the console and on a phone of each platform.

## 9. Verify the deployment

Run through this once before letting agents in. With the API on its own host, step 7.3 says
which name each check uses.

- [ ] `curl -s https://agency.example.com/healthz` and `/readyz` both answer 200 from your laptop.
- [ ] The certificate is valid: `curl -sI https://agency.example.com` shows no TLS error, and the
      browser shows the padlock.
- [ ] `curl -s https://agency.example.com/api/v1/webhooks/voicelink/webrtc-status/check` answers
      with JSON from the server (any status), not the console's HTML. That proves `/api/*` reaches
      the server.
- [ ] Ports 8080, 8081 and 3021 are closed from outside:
      `nc -zv -w 3 203.0.113.10 8080` fails.
- [ ] Super-admin: log in (over the tunnel, or at its domain if you published it) with the
      password and a code, set up two-step sign-in on the first sign-in and save the recovery
      codes, then create a tenant, set its limits, add numbers, and invite a tenant admin. If it is
      published, check that another network (a phone on mobile data) gets a 403.
- [ ] The invite mail arrives, its link starts with `https://agency.example.com`, and Google or
      email sign-in works.
- [ ] Upload a small roster CSV (proves S3).
- [ ] One real call on a test campaign: it rings, connects to the agent's browser, the status
      moves through the console, and the recording plays back if recording is on.
- [ ] Inbound calls (only if a credential will have inbound enabled, step 8.6): `MEDIA_WORKERS=0`;
      `PLIVO_INBOUND_FALLBACK_ANSWER_URL` set to the fallback XML hosted off this deployment, and
      `curl -si` on it answers 200 with the XML; the boot log has neither inbound warning
      ("MEDIA_WORKERS is above 0", "no PLIVO_INBOUND_FALLBACK_ANSWER_URL"); one test call to a
      linked number on a route reaches an agent (`docs/operations.md`, "Setting up inbound calls
      for a tenant").
- [ ] Twilio (only with step 8.9): the boot log is clean of Twilio settings errors; a test call on
      the Twilio account rings, connects and its recording plays; with Twilio inbound,
      `TWILIO_INBOUND_FALLBACK_URL` answers 200 with the TwiML and the boot log has no "no
      TWILIO_INBOUND_FALLBACK_URL" warning. Before `TWILIO_WEBHOOK_BASE_URL` is set in production:
      the staging check (`docs/operations.md`, "Twilio: the staging check").
- [ ] The full pre-deploy checklist in [`docs/status.md`](docs/status.md) ("Pre-deploy checklist").

## 10. Variant: AWS load balancer and ACM instead of Caddy

Use this when you want the certificate managed by AWS, or WAF in front. The chain is still two
proxies (the ALB plus nginx), so `TRUST_PROXY_HOPS=2` stays.

1. **Certificate:** request a public certificate in ACM for `agency.example.com`, with DNS
   validation. Add the `CNAME` record ACM shows to your DNS and wait for "Issued".
2. **Target group:** instance type, HTTP, port 8080, the VM as its target. Health check path
   `/readyz`, success code 200. (With a single target, an ALB whose targets are all unhealthy still
   routes to them, so a failing probe does not by itself take the console down.)
3. **Load balancer:** internet-facing ALB in two public subnets, with its own security group allowing
   80 and 443 from anywhere. Listener 443 forwards to the target group using the ACM certificate;
   listener 80 redirects to 443. Set *Attributes → Connection idle timeout* to 3600 seconds to
   match nginx's 1 h WebSocket timeout (the default is 60).
4. **VM:** change the `agency-app` security group to allow 8080 only from the ALB's security group,
   and close 80 and 443 on the VM. In `docker/.env`, set `CONSOLE_BIND` to the VM's private IP (for
   example `CONSOLE_BIND=172.31.5.20`) so the ALB can reach nginx, and run
   `docker compose -f docker/docker-compose.prod.yml up -d` again. Do not install Caddy.
5. **DNS:** in Route 53, an `A` alias record from `agency.example.com` to the ALB. At another DNS
   provider, a `CNAME` from `agency` to the ALB's DNS name (an apex domain needs `ALIAS`/`ANAME`).
   You no longer need the Elastic IP for DNS, but keep it on the VM if VoiceLink allow-lists
   your outbound IP.

The ALB appends to `X-Forwarded-For` by default, which is what the hop count expects. The
super-admin still goes over the SSH tunnel.

## 11. Other clouds

The shape is the same everywhere: one VM running the compose file, Supabase Postgres over verified
TLS, a static public IP, a DNS record and a TLS terminator. The S3 bucket and the reports renderer
stay on AWS (section 3.4), and the database stays on Supabase: create the project in the region
nearest the VM.

| Cloud | VM | Static IP |
|---|---|---|
| GCP | Compute Engine | Reserved static external IP |
| Azure | Virtual Machine | Static public IP |
| DigitalOcean | Droplet | Reserved IP |

Section 3.3 applies unchanged: `DB_SSL_CA` is Supabase's CA, *Network Restrictions* allow the static
IP, and a VM without outbound IPv6 uses the session pooler.

The check in step 5.1 (`psql` with `sslmode=verify-full`, against the hostname you will put in
`DATABASE_URL`) tells you before first boot whether the server will verify the certificate. A
certificate issued for a name other than the one you connect with fails the same way in both. Keep TLS verification on; `DB_SSL_REJECT_UNAUTHORIZED=false` is a last resort.

**Container platforms** (ECS, Cloud Run, Kubernetes, App Service) are possible but not packaged.
They must keep every invariant in section 1: exactly one task or pod and never two during a
rollout (use stop-then-start, not rolling updates), a 45 s or longer stop grace, WebSocket idle
timeouts of an hour, a persistent non-evicting Redis, the nginx container in front of the server,
and `TRUST_PROXY_HOPS` equal to the real number of proxies. Cloud Run's request timeout and
scale-to-zero, for example, break the dialer.

## 12. Day-2 operations

### Deploying a new version

```bash
cd ~/magick-agency && git fetch && git checkout <new tag or commit>
```

```bash
docker compose -f docker/docker-compose.prod.yml up -d --build
```

**A release that changes the Redis image** (its tag or digest in `docker-compose.prod.yml`) needs
the server stopped first. When both images change, `up` stops Redis before the server, so the
server's shutdown (hanging up live calls, giving up campaign leases, clearing call tokens) would
run with Redis already gone. Build, stop the server and the web container, then start everything:

```bash
docker compose -f docker/docker-compose.prod.yml build
```

```bash
docker compose -f docker/docker-compose.prod.yml stop server web
```

```bash
docker compose -f docker/docker-compose.prod.yml up -d
```

The outage is as long as an ordinary deploy's.

With reports on (step 3.5), apply `aws/terraform` at the same release first (its plan builds
the renderer from the checkout), then deploy the server: the live renderer must read the datasets both the old and the new server write
([`aws/README.md`](aws/README.md), "Deploy order").

Migrations run on start. There is one server, so a deploy is a short outage: shutdown hangs up
live calls, and agents come back in `break` and have to go available again. Deploy outside calling
hours. Rolling back to an older commit does not undo a migration; check what a release adds to
`packages/db/migrations` before going back past it. `0035_one_station_per_agent.sql` keeps the index the
previous image joins on, so going back past it needs no `migrate:down`; the one difference is that
an agent live in another tenant is then refused with a 500 rather than the named 409 until they
leave there (the database still holds them to one live session).
`0096_predictive_campaign_settings.sql` (predictive dialling) adds six columns with defaults, so going back
past it needs no `migrate:down` either: the older image ignores them and dials every campaign,
a predictive one included, by power. Two of its CHECKs bind only predictive campaigns, which the
older image cannot see: a PATCH of such a campaign's contact assignment to agents, or of its pause
limit to at or under its target, answers a 500 instead of the 409 or 400 the release gives
(nothing wrong is stored). Move those campaigns to power first, or leave them alone until the
release is back. `migrate:down` of 0096 works, but drops every campaign's predictive settings.

**Before deploying a release with an index on a large table.** A plain `CREATE INDEX` in a
migration blocks writes to its table while it builds. `0039_retention_purge_indexes.sql` adds two
on `agency_calls` and `agency_inbound_calls`: if `agency_calls` holds more than about a million
rows, build them `CONCURRENTLY` first with the server running ([`db-hygiene.md`](db-hygiene.md)
§2). `0050_promise_summary_indexes.sql` (the Live floor's promises summary) adds three, one on
`agency_call_attempts`: if that table holds more than about a million rows, build them the same
way first. `0038_table_storage_settings.sql` to `0040_drop_duplicate_indexes.sql` change storage
settings and indexes only, so going back past them needs no `migrate:down`. Nor does
`0051_campaign_stopping_at.sql`: an older image ignores the nullable `stopping_at` and reads a stop's
time from its audit row again. `0053_account_callbacks_index.sql` (the Live floor's callbacks list)
adds one on `agency_contacts`, partial (the pending contacts whose last call was a conversation or
that an inbound miss booked): if `agency_contacts` holds more than about a million rows, build it
`CONCURRENTLY` first the same way; going back past it needs no `migrate:down` (an index only). Nor
do `0054_analysis_vendor_answers.sql` and `0055_analysis_vendor_answer_indexes.sql`: an older image
ignores the nullable `vendor_refused_at` and `completed_at` and has no summary delay at all, so every
pending call shows the ordinary pending copy again. `0121_contacts_source_contact_index.sql` (what an
erasure and the retention purge read for each contact they delete) adds one on `agency_contacts`,
partial (a retry campaign's contacts): above about a million rows build it `CONCURRENTLY` first the
same way; going back past it needs no `migrate:down` (an index only). "Erase this number" may time
out for a number in many campaigns until it is deployed: erase that number again afterwards.

**Before deploying the call log release (`0069` to `0073`)** ("One call log per campaign",
`docs/call-log.md`). Five migrations ship together. On a small database nothing is needed before
the deploy: they run in seconds with the server down. Where `agency_inbound_calls` or
`agency_call_attempts` holds more than about a million rows, do the steps below first, **in this
order, with the server running**; each migration is written to find its work done. Check the
sizes first (`db-hygiene.md` §2 has the query).

**The order of the release itself: the server first, then the console, then the app.** The new
agent app reads `GET /proxy/agency/my-calls`, which only the new server has. An APK handed out
before the server is deployed shows "My calls needs a newer version of the server. Ask your admin
to update it." in its My calls tab until the server is updated (the rest of the app works). So
deploy the server, then distribute the APK.

1. **Add 0069's two columns** (only if `agency_inbound_calls` is large). The running server
   ignores them.

   ```sql
   ALTER TABLE agency_inbound_calls
     ADD COLUMN IF NOT EXISTS campaign_id UUID,
     ADD COLUMN IF NOT EXISTS campaign_source VARCHAR(16);
   ```

2. **File the existing matched calls in batches**, each batch its own transaction, until one
   reports `UPDATE 0`. 0069 does this inside its own transaction with the server down; on a large
   table that is the long part, so it is done here instead.

   ```sql
   BEGIN;
   SET LOCAL lock_timeout = '5s';
   ALTER TABLE agency_inbound_calls DISABLE TRIGGER trg_agency_inbound_calls_updated_at;
   UPDATE agency_inbound_calls
      SET campaign_id = matched_campaign_id, campaign_source = 'contact'
    WHERE id IN (SELECT id FROM agency_inbound_calls
                  WHERE matched_campaign_id IS NOT NULL AND campaign_id IS NULL
                  LIMIT 10000);
   ALTER TABLE agency_inbound_calls ENABLE TRIGGER trg_agency_inbound_calls_updated_at;
   COMMIT;
   ```

   The trigger is switched off inside each batch so the calls' `updated_at` is kept, as the
   migration keeps it. `DISABLE TRIGGER` holds a lock that makes the server's own writes to this
   table wait until the batch commits (well under a second at 10,000 rows), so keep the batches
   that size and never leave one open; a batch that fails rolls back with the trigger still on.

3. **Build the three large indexes `CONCURRENTLY`**, each statement on its own
   (`db-hygiene.md` §2 has them and the check that each is valid):
   - 0070's `idx_agency_inbound_calls_campaign` on `agency_inbound_calls`. It can be built now
     because step 1 added its column; build it after step 2, so it is built once over the filed
     calls. 0070 creates it `IF NOT EXISTS` and refuses an invalid one.
   - 0072's `idx_agency_attempts_account_created` on `agency_call_attempts`.
   - 0073's `idx_agency_inbound_calls_from` on `agency_inbound_calls`.

   0070's other index, `idx_agency_manual_calls_callback_of`, cannot be built beforehand (its
   column is added by 0069 itself). It needs no pre-build: it is partial on a column that is
   empty on this release, so its build is one read of `agency_manual_calls` and writes nothing.

4. **Deploy.** What still runs with the server down, and what it costs:
   - 0069 finds the columns (`ADD COLUMN IF NOT EXISTS`; it fails, changing nothing, if they
     were added with other types), files only the calls that arrived since the last batch, adds
     `agency_manual_calls.callback_of_inbound_call_id` (a nullable column, no rewrite) and its
     CHECK `NOT VALID` (no read).
   - 0070 finds its inbound index, builds the empty call-backs index (one read of
     `agency_manual_calls`), and **validates 0069's CHECK: one read of `agency_inbound_calls`**.
     That read is the one thing here that grows with the table and cannot be done beforehand; it
     takes a lock that lets reads and writes through, and on 2 million rows it is seconds.
   - 0071 creates an empty table and adds one nullable column with a small partial index to
     `agency_inbound_routes` (a few rows per account).
   - 0072 and 0073 find their indexes and only add their comments.

   Every one of them starts with a 10-second `lock_timeout`.

**Going back past this release** needs no `migrate:down`, and none should be run: an image from
before it ignores the new columns, the new table and the indexes. While the older image runs,
this lapses, and all of it comes back with the newer image unless a line says otherwise:

- **Inbound calls are not filed.** The older image does not write `campaign_id`, so the calls that
  arrive while it runs are in no campaign's Call log. **After rolling forward again, run step 2's
  batch until it reports `UPDATE 0`**: it files the calls whose caller matched a campaign's list.
  A call from an unknown caller that arrived meanwhile stays under no campaign; nothing files it
  later (CL10).
- **The setting is not enforced**: a soft-phone call can be dialled, and an inbound outcome
  saved, with no campaign.
- **A running campaign that exists only to receive unknown callers completes itself within
  seconds**, because the older pacing leader completes any running campaign with nothing left to
  dial. This one does not come back: a completed campaign cannot be restarted. After rolling
  forward, point the route at another campaign (or a new one) and start that.
- **Clients that were not rolled back with the server break where they read the new routes.**
  The new agent app's My calls tab shows "My calls needs a newer version of the server…" (the
  older server has no `/my-calls`); the rest of the app works. A console that is not rolled back
  cannot load All calls, the campaign Call log (its combined read), the inbound Call page or
  Settings › Calls. Roll the console back with the server; the app cannot be recalled, so its My
  calls stays down until the server is rolled forward.
- **Customer history shows no inbound calls**, and Insights and the campaign report no inbound
  figures.
- **One test of the older code goes red on the newer schema**, which matters only to somebody
  running the older suite against a migrated database: its IQ49 plan check
  (`inbound-follow-up.test.ts`) expects `idx_agency_inbound_calls_answered_from`, and on its
  handful of unanalysed rows the planner may now take 0073's `idx_agency_inbound_calls_from`
  instead. The read itself is correct on either index.

**Going back past live call listening** (`0047_listen_sessions.sql`,
`0048_listen_sessions_unverified.sql`, `0049_listen_history_index.sql`). No `migrate:down` is
needed, and none should be run: an image from before them has no listen routes and never reads or
writes `agency_listen_sessions`, `live_at` is nullable, the CHECKs bind only what this release
writes, and 0049 is an index. Listens open at the deploy end with the shutdown. The table is left
as it is: the older image's audit maintenance does not purge it, so its rows outlive the audit
horizon until the release is rolled forward again, whose maintenance then catches up. The downs
are deliberate refusals: 0047's while any session row exists (the record of who listened), 0048's
while any row ended `access_unverified`; 0049's only drops the index. If an image that knows 0047
but not 0048 ever runs on this schema, every session it writes has `live_at` NULL, so after
rolling forward those listens, though they carried audio, are missing from "Listened to by" and
the Listening history; restore them with

```sql
UPDATE agency_listen_sessions SET live_at = started_at WHERE live_at IS NULL AND frames_sent > 0;
```

**Deploying or going back past the 3 s abandonment grace** (`0074_abandonment_grace_rollup_rebuild.sql`,
decision AG1). The release counts a call abandoned only when its audio connects more than 3 s after
the carrier's answer (it was 1 s). Every abandonment figure read from the attempts (the rolling 24h
rate and the auto-pause, `/stats`, call lists, Compare agents) changes with the deploy, history
included. 0074 marks every Insights rollup bucket for a rebuild; the rollup job works through them
newest first at about 45 buckets a second, so Insights says "updating" for a while after the
deploy, and above about 30,000 buckets (`SELECT count(*) FROM agency_insights_rollup_buckets`)
`agy-insights-rollup-behind` fires until the backlog drains. Dialling is unaffected. Going back to
an image from before it needs no `migrate:down` (0074 changes no schema), but the older image
counts with 1 s again, and only the buckets its job happens to rebuild go back to 1 s; rolling
forward again does not re-run 0074, so Insights then mixes the two definitions. After rolling
forward past such a rollback, mark every bucket again with the server running:

```sql
INSERT INTO agency_insights_rollup_dirty (campaign_id, bucket_start)
SELECT campaign_id, bucket_start FROM agency_insights_rollup_buckets ORDER BY bucket_start DESC, campaign_id;
```

**Deploying the per-campaign abandonment grace** (`0075_abandonment_grace_setting.sql`,
`0076_abandonment_grace_check_validate.sql`, decisions AG2–AG5). 0075 adds a column with a constant
default to `agency_campaigns` and to `agency_call_attempts` (on Postgres 11 and later the default is
stored once, so there is no rewrite and no scan, but each takes its table's ACCESS EXCLUSIVE for the
moment it takes, under a 10-second `lock_timeout`) and the attempt CHECK `NOT VALID`. 0076 validates
that CHECK: **one read of the whole of `agency_call_attempts`**, which lets reads and writes through
but runs while the server is down for the deploy. On a small database nothing is needed. Where
`agency_call_attempts` holds more than about a million rows (`db-hygiene.md` §2 has the size query),
do all three first, **with the server running**, each statement on its own:

```sql
SET lock_timeout = '10s';
```

```sql
ALTER TABLE agency_call_attempts ADD COLUMN IF NOT EXISTS bridge_grace_ms INTEGER NOT NULL DEFAULT 3000;
```

```sql
ALTER TABLE agency_call_attempts
  ADD CONSTRAINT ck_agency_attempt_bridge_grace
    CHECK (bridge_grace_ms IN (1000, 2000, 3000, 4000, 5000)) NOT VALID;
```

```sql
SET statement_timeout = 0;
```

```sql
ALTER TABLE agency_call_attempts VALIDATE CONSTRAINT ck_agency_attempt_bridge_grace;
```

The running image never names the column, so its dials take the default (3000, the grace every
call is judged by until the deploy). Then deploy: 0075 finds the column and the CHECK (it refuses,
changing nothing, either one added with another definition) and 0076 finds the CHECK already
validated. Every existing call keeps 3 s, so no figure changes and Insights needs no rebuild.
**Going back** past this release needs no `migrate:down`: an older image ignores both columns,
inserts attempts with the default, and judges every call by its own constant (3 s), so a campaign
set to another grace is judged by 3 s again until the newer image returns; the setting itself is
kept.

**A migration that fails on its lock timeout.** Migrations that lock a busy table give up after
10 s (`SET LOCAL lock_timeout`) rather than queue every query behind them; the server then does
not start. Find and end what holds the lock, then start it again ([`db-hygiene.md`](db-hygiene.md)
§6).

**Going back past Mode B** (`0036_inbound_ring.sql` and `0037_away_ring_sessions_index.sql`, ringing
away agents' phones, 8.7). Their downs drop the push devices, the ring columns and the absence's
start, but leave two things an older image does not know: session rows on `break` with
`break_reason = 'away_ring'` (a break code the older console and app cannot word), and agent keys
in Redis carrying `ring = 1` (and `push = 1` beside a ring in flight). In this order:

1. Switch `agency_inbound_ring_enabled` off everywhere (Feature Flags: every account and tenant
   override, and the global default) and wait two minutes: the reconcile (every 60 s) ends every
   absence (`flag_off`), each phone gets its `ring_off` and drops its "rings this phone" notice,
   and a ring in flight runs to its end first.
2. Stop the server (`docker compose -f docker/docker-compose.prod.yml stop server`).
3. From a checkout of **this** release (the older one has no down for these files), run the downs
   twice, newest first, with the database's URL (`docs/operations.md` "Migrations"):

   ```bash
   cd packages/db
   DATABASE_URL=postgresql://... pnpm migrate:down   # 0037
   DATABASE_URL=postgresql://... pnpm migrate:down   # 0036
   ```

4. Rewrite what the downs leave, so the older image sees a plain pause:

   ```sql
   UPDATE agency_agent_sessions SET break_reason = 'device_away', updated_at = now()
    WHERE left_at IS NULL AND break_reason = 'away_ring';
   ```

   ```bash
   # REDIS_KEY_PREFIX as in docker/.env (empty by default); -a/-h/-p as for your Redis.
   redis-cli --scan --pattern "${REDIS_KEY_PREFIX}agency:agent:*:state" \
     | xargs -r -I{} redis-cli HDEL {} ring push
   ```

   A key without the fields is left as it was.
5. Check out the older release and start it. Agents who were away come back on a break and press
   Available, as after any deploy.

Skipping step 1 leaves phones showing that they ring for inbound calls when nothing will ring
them, until the agent opens the app.

### Changing configuration

- A server setting (`docker/.env`):
  `docker compose -f docker/docker-compose.prod.yml up -d --force-recreate server`.
- A `VITE_*` value is baked into the console: rebuild the web image with
  `docker compose -f docker/docker-compose.prod.yml up -d --build web`.

### Changing the domain

Update all of these together, then recreate the server:

1. the new DNS record (and Mailjet's records if the mail domain changes);
2. the Caddyfile (or the ACM certificate and ALB listener);
3. Firebase's authorised domains;
4. `CONSOLE_BASE_URL`, `VOICELINK_WEBHOOK_BASE_URL`, (with Plivo) `PLIVO_WEBHOOK_BASE_URL` and
   (with Twilio) `TWILIO_WEBHOOK_BASE_URL` in `docker/.env`; then Re-point every credential with
   inbound enabled, Plivo's and Twilio's (the carrier keeps the URLs it was given);
5. with the API on its own host (step 7.3), `CORS_ALLOWED_ORIGINS` and `CONSOLE_API_BASE_URL`, then
   rebuild `web`.

Invites already sent still carry the old domain; keep the old name redirecting for a while, or
resend them. Calls in progress at the switch keep reporting to the old webhook base.

### Logs, monitoring, backups

- Logs: `docker compose -f docker/docker-compose.prod.yml logs -f server` (also `web`, `redis`).
  They rotate at 5 × 20 MB per container. To keep them longer, ship them with OpenTelemetry or
  the CloudWatch agent.
- Metrics, traces and alerts: set the three `OTEL_*` values (`OTEL_SERVICE_NAME=magick-agency` for
  production) and apply [`grafana/`](grafana/README.md).
- Uptime: point an external check at `https://agency.example.com/readyz`.
- Postgres holds all business data: rely on Supabase's daily backups (paid plans; add
  point-in-time recovery for finer restores, [`db-hygiene.md`](db-hygiene.md) §3), and before every release that adds a migration take
  your own dump, with a `pg_dump` at least as new as the project's Postgres:

  ```bash
  docker run --rm -v ~/supabase-ca.pem:/ca.pem:ro -v ~/backups:/out postgres:17-alpine pg_dump "host=<host> port=5432 dbname=postgres user=<user> sslmode=verify-full sslrootcert=/ca.pem" -Fc -f /out/pre-<tag>.dump
  ```

  The dump holds every customer's number, notes and call analysis, and the sealed carrier secrets.
  Encrypt it before it leaves the VM, to a key kept off the VM (SEC127): with
  `age` (the file encryption tool, `apt-get install age`) and the public key of whoever keeps the backups,

  ```bash
  age -r <age1… public key> -o ~/backups/pre-<tag>.dump.age ~/backups/pre-<tag>.dump && shred -u ~/backups/pre-<tag>.dump
  ```

  and decrypt with `age -d -i <identity file>` only where you restore. Keep the dumps for a fixed
  time (a release's rollback window), not for ever. Dump as the owner (`postgres`), not the
  server's own role (6.1), which can only read the tables granted to it.
- Redis holds leases and call tokens, not business data. Its volume (`redisdata`) matters across
  restarts during live calls; it does not need backups.
- A release that moves Redis up a major (7 to 8) carries the volume across: the new Redis loads the
  old one's AOF on its first start. It does not go back: Redis 7 refuses the files Redis 8 writes
  ("Can't handle RDB format version") and restarts over and over, and the server, which waits for
  a healthy Redis, does not start. So to roll back a release past that move, keep Redis 8 and roll
  back the server and the web image only. After `git checkout <older tag>`, name them and pass
  `--no-deps`, which leaves the running Redis as it is:

  ```bash
  docker compose -f docker/docker-compose.prod.yml up -d --build --no-deps server web
  ```

  An older server runs on Redis 8 (the commands it uses did not change). Until you move forward
  again, do not run a plain `up -d` on that checkout: it would recreate Redis as 7. If you must run
  the older Redis, stop between calls and start it empty (the volume holds leases and call tokens
  only):

  ```bash
  docker compose -f docker/docker-compose.prod.yml stop server web
  ```

  ```bash
  docker compose -f docker/docker-compose.prod.yml rm -sf redis && docker volume rm magick-agency-prod_redisdata
  ```

  ```bash
  docker compose -f docker/docker-compose.prod.yml up -d
  ```
- Disk: after each deploy, clear old images and build cache, which otherwise fill a 20 GB disk in a
  few releases:

  ```bash
  docker image prune -f && docker builder prune -f
  ```

### Rotating secrets

- S3 key: `aws/README.md` ("The state holds the server's secret access key"). On the instance role
  there is no key to rotate ("Server credentials").
- `SUPER_ADMIN_JWT_SECRET`: changing it signs every super-admin out (and voids any sign-in
  half-way through its two steps); nothing else depends on it. Set a new value of 32 characters or
  more (`openssl rand -base64 48`) in `docker/.env` and recreate the server; admins sign in again
  with their password and a code. A value under 32 characters logs
  `SUPER_ADMIN_JWT_SECRET is shorter than 32 characters` at every boot until replaced.
- `TELEPHONY_CREDENTIAL_KEYS`: add a new id and make it the active one; keep every old id listed
  while anything is sealed under it (carrier credentials, MagickVoice keys, super-admins'
  authenticator secrets). `node dist/rewrap-telephony-credentials.js` moves all three under the
  active key (its `--dry-run` counts what is left); drop an old id only once the dry run reports
  nothing. The same script moves them to KMS (`docs/operations.md`, "Moving the credential key to
  KMS"). An admin whose secret was sealed under a dropped id cannot sign in until their two-step
  sign-in is reset (8.3).
- `RECORDING_URL_SIGNING_SECRET`: changing it breaks recording links already handed out.
- `AUDIT_NUMBER_HASH_SECRET`: never rotate it. Audit rows hold a hash of a customer's number made
  with it, and a new key no longer matches them to a complaint.
- Database password: reset it in Supabase (*Database settings → Reset database password*), update
  `DATABASE_URL`, recreate the server. The old password stops working at once, so do both
  together, outside calling hours.
  With the server's own role (6.1), reset its password with `alter role magick_app password '…'`
  and update `DATABASE_URL`; the `postgres` password goes in `DATABASE_MIGRATION_URL`.
- `PUSH_FCM_SERVICE_ACCOUNT_JSON_B64`: generate a new key for the service account, replace the
  value, recreate the server, then delete the old key in the Firebase console (8.7). Nothing an agent
  holds changes: their phones' tokens are the app's, not the key's.
- `AGENCY_REPORTS_CALLBACK_SECRET`: `aws/README.md`, "Rotating the callback secret". Two applies
  with the server switched in between (it accepts the old secret as
  `AGENCY_REPORTS_CALLBACK_SECRET_PREVIOUS` meanwhile), so no callback is refused.

## 13. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Caddy log warns `stapling OCSP` … `no OCSP server specified in certificate` | Expected with Let's Encrypt certificates, which no longer carry an OCSP address | Nothing; the certificate is fine (step 7.2) |
| Caddy log shows ACME / challenge errors | DNS not pointing at this host yet, port 80 closed, Cloudflare proxy on, or a `CAA` record excluding Let's Encrypt | Fix DNS or the security group; `sudo systemctl reload caddy` |
| `permission denied` on the Docker socket | Shell is `ssm-user` (Session Manager), or the `docker` group change has not applied | `sudo -iu ubuntu`, or log out and back in |
| `docker compose ... --build` says buildx is missing or too old | Ubuntu's `docker.io` only suggests the buildx plugin | `sudo apt-get install -y docker-buildx` |
| The console's *EC2 Instance Connect* tab fails to connect | TCP 22 not open to the Instance Connect range, or the `ec2-instance-connect` package missing | `enable_instance_connect = true` in `aws/terraform`; `sudo apt-get install -y ec2-instance-connect` over Session Manager |
| Console loads, but every API call fails and the browser console says `blocked by CORS policy` | The console's origin is not in `CORS_ALLOWED_ORIGINS` (a typo, a trailing slash, an old name), or the `web` image was built with `CONSOLE_API_BASE_URL` and the server was not restarted with the allow-list | Fix `CORS_ALLOWED_ORIGINS`, restart `server`; check with the `curl` in step 7.3 |
| Super-admin domain answers 403 | Your IP is not in the Caddyfile's allow-list (it changed, or you are on another network) | Update `remote_ip`, `sudo systemctl reload caddy`; the tunnel still works meanwhile |
| Super-admin sign-in says two-step sign-in is unavailable (503 `mfa_unavailable`) | Neither `TELEPHONY_CREDENTIAL_KEYS` nor `TELEPHONY_CREDENTIAL_KMS_KEY_ID` is set (boot logged an error), or the admin's secret was sealed under a key no longer configured (the keyring removed before the rewrap script ran) | Set the key (6.3, 8.6) and recreate the server; put the old keyring back and run the rewrap script; for one admin, reset their two-step sign-in (8.3) |
| Super-admin sign-in says "Sign-in is unavailable right now" (503) | Redis did not answer: the lockout count is kept there and sign-in fails closed without it | Check `docker compose ps` and Redis's logs; sign-in works again once `/readyz` is 200 |
| "Too many failed sign-ins. Try again in 15 minutes." | Ten failed passwords or codes for that address | Wait 15 minutes. A code that keeps failing means the phone's clock is off: set it to automatic |
| Server exits with `unable to verify the first certificate` | `DB_SSL_CA` missing or wrong | Redo step 6.1; test with step 5.1 |
| Server (or step 5.1) times out or says `ENETUNREACH` / `Network is unreachable` on `db.<ref>.supabase.co` | The direct host is IPv6 only, and the VM has no IPv6 | The session pooler's host and user (3.3), or Supabase's IPv4 add-on |
| Migrations fail with `function uuid_generate_v4() does not exist` | `extensions` is not on the database role's `search_path` | The `alter role` in 3.3 ("Extensions"), restart the Supabase project so the pooler reconnects, then restart the server |
| Under load, queries fail with `Max client connections reached` or `53300` | The pooler's pool size or `max_connections` is below what the server's pools can open | Raise the pool size, or lower `DB_POOL_MAX` and the workers' pools (`docs/operations.md`, "Postgres connections") |
| Server exits listing missing keys (`FIREBASE_PROJECT_ID`, `VOICELINK_*`) | Production requires them | Fill them in `docker/.env` |
| Server exits on TLS parameters in `DATABASE_URL` | `sslmode=...` or similar in the URL | Remove it; TLS comes from `DB_SSL_CA` |
| Database auth fails but the password is right | An unquoted `$` or ` #` in `docker/.env`, or an unencoded `@` in the URL | Single-quote the value; percent-encode the password |
| `auth/unauthorized-domain` at sign-in | Domain not in Firebase's authorised domains | Step 8.1 |
| No SMS arrives for a mobile number sign-in | The Phone provider is off, the project is not on the Blaze plan, or the SMS region policy does not allow the country | Step 8.10, 1 to 3 |
| Everybody's sign-in fails after App Check was enforced | A client in use sends no App Check token | Stop enforcing it for Authentication (step 8.10, 7) |
| Sign-in works, then every API call is 401 | `FIREBASE_PROJECT_ID` does not match the console's `VITE_FIREBASE_PROJECT_ID` | Make them the same project; rebuild `web` if the console side was wrong |
| Calls ring but the console never shows them connecting or ending | `VOICELINK_WEBHOOK_BASE_URL` wrong (bare origin, old domain, http) | Step 6.2; recreate the server |
| Plivo accounts are not offered for campaigns, start or resume of a Plivo campaign answers 409 `carrier_not_ready`, or every Plivo dial fails before it reaches Plivo (call rows `failed` with `CARRIER_DIAL_NOT_SENT`, the log "Plivo dial not sent", and the campaign auto-paused `carrier_refusing_calls` after five) | `PLIVO_WEBHOOK_BASE_URL` unset (a value that is not an absolute `https:` URL without a query or fragment stops the server from starting, with that message) | Step 8.6; recreate the server, then resume the campaign |
| A Plivo campaign pauses by itself (`carrier_auth`, `carrier_account_unavailable` or `carrier_refusing_calls`) | Plivo refused the credential (401), the credential is no longer active, or Plivo refused five dials in a row (a destination not enabled, no credit, a caller ID it rejects) | `docs/operations.md`, "Enabling Plivo for a tenant", "Automatic pauses" |
| The service's Twilio account is not offered for campaigns, or a campaign on it answers 409 `carrier_not_ready` | `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` unset, or `TWILIO_WEBHOOK_BASE_URL` unset | Step 8.9; recreate the server |
| Twilio dials fail before they reach Twilio (log "Twilio dial not sent: …"), or a Twilio campaign pauses by itself | As the two Plivo rows above, with Twilio's settings and account | Step 8.9; `docs/operations.md`, "Enabling Twilio" |
| Twilio callbacks refused (WARN "Twilio callback with a signature that does not verify — refusing") | `TWILIO_WEBHOOK_BASE_URL` is not the URL Twilio called (another host, a different path, a proxy rewriting it), or the Auth Token changed at Twilio | Set the base to the public URL as Twilio reaches it; rotate the credential's secret, or set `TWILIO_AUTH_TOKEN` for the service's account |
| Uploads fail with "S3 client not initialized" | `S3_AUDIO_BUCKET` / `AWS_*` missing | Step 3.4 |
| Recording playback answers 502 "not hosted on an allowed carrier host" | Recordings come from another VoiceLink host | `VOICELINK_RECORDING_HOSTS` (`docs/operations.md`, "Recordings") |
| A recording does not play and the browser console says "Refused to load media" (or sign-in, analytics or the API name is "Refused to connect") | The web image was built before the host was set: the Content-Security-Policy is written at build | Set the value in `docker/.env` and rebuild `web` (`docs/security.md` SEC62, SEC63) |
| The console says "We could not reach the service that stores this recording" | One of the proxy's failure reasons (host, redirect, carrier status, timeout, network) | `recording_fetch_failures_total` by `reason`, then the `recording-proxy` logs (`docs/operations.md`, "Recordings that will not play") |
| Calls are recorded with recording off | The carrier records anyway (VoiceLink is never told); we discard and count it | `recording_discarded_unrequested_total` (`docs/operations.md`, "Recordings a call did not ask for") |
| Recording links stop working after every restart | `RECORDING_URL_SIGNING_SECRET` unset | Set it once and keep it |
| Agents' station sockets drop every minute | A load balancer idle timeout at its default | 3600 s (section 10) |
| All users hit rate limits together | `TRUST_PROXY_HOPS` lower than the real chain (for example 1 behind Caddy, or 2 behind Cloudflare's proxy) | Match it to the number of proxies |
| Invite links point at the wrong host | `CONSOLE_BASE_URL` | Fix it; resend the invites |
| Reports stay "rendering" and then fail `render_timed_out` | The renderer never reached the server: `AGENCY_REPORTS_CALLBACK_BASE_URL` wrong, the secrets differ, or the Lambda fails (its logs, the queue's DLQ) | `docs/operations.md`, "Reports: when runs are stuck" |
