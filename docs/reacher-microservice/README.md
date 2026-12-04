# Isolated Reacher microservice

Reacher runs independently in its own Compose project. The pinned image is `reacherhq/backend:v0.11.11` at digest `sha256:658de20fac2bc49360eb81c2ed365c5bdc9eb3285ff05f366328aeab990eba64`. The official image is Linux AMD64 and the original local container ran under Docker Desktop emulation on Apple silicon. Use an AMD64 Linux production host and confirm with `docker info --format '{{.OSType}}/{{.Architecture}}'` before starting. Production architecture has not been observed. The synchronous image uses neither PostgreSQL nor RabbitMQ and needs no persistent volume. [Official image](https://hub.docker.com/r/reacherhq/backend/tags), [versioned backend](https://github.com/reacherhq/check-if-email-exists/tree/v0.11.11/backend).

## Local setup

1. Copy `.env.reacher.example` to `.env.reacher`, set mode `600`, and enter the controlled `RCH__FROM_EMAIL`, actual outbound identity `RCH__HELLO_NAME`, and a random `RCH__HEADER_SECRET` (generate with `openssl rand -hex 32`). Use a hostname delegated to this SMTP egress and confirm the PTR and forward address. Check SPF authorization for the direct SMTP egress through the sender domain administrator.
2. Check whether port 8080 is occupied. Set `REACHER_PORT` if another local service needs it. To adopt the existing ad hoc `reacher-local`, stop and rename it before starting this Compose project. Confirm ownership of that container before making changes. The replacement uses the same name, with a localhost-only port binding.
3. Pull, validate and start the service.

```sh
docker compose --env-file .env.reacher -f compose.reacher.yml config --quiet
docker compose --env-file .env.reacher -f compose.reacher.yml pull
docker compose --env-file .env.reacher -f compose.reacher.yml up -d
docker inspect --format '{{.State.Health.Status}}' reacher-local
curl --fail http://127.0.0.1:8080/version
```

The same Compose command prefix accepts `logs --tail 100`, `stop`, `restart` and `down`. Use `up -d` after changing environment settings. An upgrade requires a reviewed image tag and digest change followed by `pull`, `up -d`, and health/contract tests.

## Environment and policy

`RCH__FROM_EMAIL` is SMTP MAIL FROM and `RCH__HELLO_NAME` is EHLO/HELO. `RCH__SMTP_TIMEOUT` is in seconds. `RCH__HEADER_SECRET` protects verification routes via the `x-reacher-secret` header. `RCH__THROTTLE__MAX_REQUESTS_PER_MINUTE` applies to v1. Use the v1 client below and serialize requests. v0 lacks the upstream throttle. Keep access to the service network restricted. Reacher logs recipient addresses at info level, so Compose defaults to warn with rotated Docker logs. Keep logs and benchmark responses private.

Reacher's default SMTP transport uses port 25 and one retry. Custom port and retry count are provider-level fields `smtp_port` and `retries` in the official `[overrides.<provider>]` SMTP configuration. Use a copy of the exact version's `backend_config.toml` mounted read-only at `/home/reacher/backend_config.toml` via a Compose override if those settings are required, and include the actual sender and hostname for every modified SMTP provider. The project's `[proxy]` and `[overrides.proxies]` sections support SOCKS5. This deployment uses direct SMTP. Keep production startup disabled if the existing host cannot supply SMTP-permitted egress and controllable PTR. [Versioned configuration](https://github.com/reacherhq/check-if-email-exists/blob/v0.11.11/backend/backend_config.toml), [versioned configuration loader](https://github.com/reacherhq/check-if-email-exists/blob/v0.11.11/backend/src/config.rs).

## Diagnostics and API

Run `node --env-file=.env.reacher deployment/reacher/diagnose.mjs`. If needed, set `DOCKER_BIN` to the bundled Docker CLI path. Set `REACHER_URL` if you changed the local port. The diagnostic uses the container for HTTPS public IPv4 discovery and TCP/SMTP to the configured sender's MX. It validates STARTTLS certificates against the receiving hostname and sends no envelope commands. HTTPS IPv4 is an observation of HTTPS routing, so use a controlled MX's SMTP logs to confirm the actual SMTP source IP, then check that IP's PTR and forward lookup. A successful greeting and TLS handshake say nothing about a recipient.

For a controlled mailbox, export the API secret into your shell and send:

```sh
curl --fail-with-body --max-time 45 \
  -H 'Content-Type: application/json' \
  -H "x-reacher-secret: ${RCH__HEADER_SECRET}" \
  --data '{"to_email":"owned-test@example.com"}' \
  http://127.0.0.1:8080/v1/check_email
```

The response includes `is_reachable`, `syntax`, `mx`, `smtp`, `misc`, and `debug`. On unexpected 401/403, check the secret on both sides. On timeouts, check provider SMTP policy and container TCP and handshake results. A sender-policy rejection or incomplete SMTP evidence leaves mailbox reachability inconclusive. The single-shot deployment leaves the queue-backed bulk endpoints disabled.

## Controlled benchmark

Run `REACHER_TEST_DOMAINS=your-test-domain.example node --env-file=.env.reacher deployment/reacher/benchmark.mjs cases.json` with actual authorized fixtures. Each manifest entry contains `email`, `authorized: true`, `category`, and optionally `expected` and `outvexaBaseline`. Categories are `valid`, `invalid`, `catch_all`, `microsoft_365`, `google_workspace`, `disposable`, `no_mx`, `temporary_failure`, and `timeout`. The runner emits one JSON line per case, including timestamp, duration, version, normalized classification and the entire upstream response. Use a controlled DNS/MX fixture to generate temporary failures or timeouts. Keep ground truth separate from observed results.

## How Outvexa uses Reacher

Each workspace picks its verifier under **Settings > Email verification > Verifier**: Built-in Outvexa engine, Reacher (self-hosted), Paid provider (Integrations), or Off. Reacher is stored as `emailVerificationMode: 'custom'` plus `verificationEngine: 'reacher'`, so the normal first-party queue (`verify.address`), batches, retries, campaign holds and result pages all work unchanged.

For each address the worker still runs Outvexa's own syntax, DNS, disposable and role checks. Only when the domain has mail servers does it call `POST {REACHER_URL}/v1/check_email` with `x-reacher-secret` and the workspace's verification sender (`from_email`). The answer is mapped as follows:

| Reacher answer | Outvexa result |
| --- | --- |
| `is_deliverable: true`, not catch-all | VALID |
| `is_deliverable: false` or `is_disabled: true` | INVALID |
| `is_catch_all: true` | CATCH_ALL |
| full inbox, or no clear answer | UNKNOWN |
| timeout, refused or reset connection, 4xx reply, proxy error | retried (5 min, 30 min, 2 h), then UNKNOWN |
| Reacher down, wrong secret, 429 throttle, broken reply | retried on the same schedule; never INVALID |
| Reacher finds no MX although Outvexa did (Reacher DNS problem) | retried, then UNKNOWN; never INVALID |
| `IpBlacklisted` / `NeedsRDNS` | UNKNOWN with the reason (fix the server IP or PTR) |

Reacher's raw `is_reachable`, `smtp` and `misc` are stored in the result's evidence (`engine: 'reacher'`). The settings page shows whether Reacher is answering via `GET /w/:workspaceId/email-verification/reacher`.

## Same-server production deployment

The existing `scripts/deploy.sh` builds the API, worker, and web under `/opt/emn/releases/<timestamp>`, uses `/opt/emn/shared/.env` on each release, flips the `current` symlink, and restarts and checks the app through systemd or PM2. When that succeeds, it reconciles Reacher from the same release. Reacher failure is logged separately and the deploy tries the previous release's Reacher definition. The optional Docker production topology uses the same Reacher definition through `docker-compose.yml`.

Reacher publishes its HTTP port on loopback only (`127.0.0.1:${REACHER_PORT:-8080}`), so the native API and worker on the same server call `http://127.0.0.1:8080` and nothing outside the server can reach it. It has 1 CPU, 1 GiB of memory, a 128-process limit, rotated JSON logs, and an automatic restart policy. In the Docker stack the API and worker reach it as `http://reacher:8080` on the internal `reacher-worker` network.

### Confirm the existing server's SMTP identity

Use the server's Docker engine and Compose plugin. Before enabling startup, confirm its architecture using `docker info --format '{{.OSType}}/{{.Architecture}}'`. The official image is Linux AMD64. A temporary container can hold the same Docker networks without starting Reacher or opening a listener. Run this from the active release after the deployment files are present. It requires no sender hostname.

```sh
cd /opt/emn/current
export REACHER_PREFLIGHT_ID="$(sudo docker compose --env-file /opt/emn/shared/.env   -f deployment/reacher/compose.production.yml run -d --no-deps   --entrypoint sleep reacher 300)"
sudo env REACHER_CONTAINER="$REACHER_PREFLIGHT_ID" REACHER_HEALTH_IN_CONTAINER=1   RCH__FROM_EMAIL=arjun@elitegrowthnetworks.com   node deployment/reacher/diagnose.mjs
sudo docker rm -f "$REACHER_PREFLIGHT_ID"
```

In preflight the application health check is expected to fail because no API is listening. The HTTPS public IP is a network observation only. Independently check the SMTP source IP in the TCP connection logs of an MX you control. Verify TCP 25, greeting, EHLO, certificate-validated STARTTLS, and the sender domain. Confirm provider policy for setting PTR and using direct SMTP, then apply the A/PTR pair below if the provider permits it. Record a provider refusal as a blocker and keep startup disabled.

### Enable the container in the existing deployment

Set the following in the existing production environment after confirming SMTP egress and DNS. Use a random internal secret and keep the environment file private.

- `OUTVEXA_REACHER_ENABLED=true` enables the optional native release hook. Keep it false while identity or egress is pending.
- `RCH__FROM_EMAIL` is an address on a domain you control (used in the SMTP check; no email is sent). Workspaces that set a verification sender use theirs instead.
- `RCH__HELLO_NAME` is the confirmed forward/reverse-matched production hostname.
- `RCH__HEADER_SECRET` is required by Reacher verification routes.
- `REACHER_URL=http://127.0.0.1:8080` tells the native API and worker where Reacher is. The app reads `RCH__HEADER_SECRET` from the same file, or `REACHER_SECRET` if you set it separately. `REACHER_TIMEOUT_MS` (default 60000) limits one check.
- Optional `RCH__PROXY__HOST`, `RCH__PROXY__PORT`, `RCH__PROXY__USERNAME`, `RCH__PROXY__PASSWORD`: a SOCKS5 proxy for when the server cannot open outbound port 25 or its IP is blocklisted.

After `npm run server:deploy` (or `sudo npm run server:reacher-restart`), open Settings > Email verification, choose Reacher, and check that the page says Reacher is answering.

For native releases, run the existing `npm run server:deploy`. For Compose deployments, activate the `reacher` profile on the existing `docker compose up -d` invocation once the values are configured. The profile is the Compose opt-in. To update only Reacher in a Compose deployment, use `docker compose --profile reacher up -d --no-deps --wait reacher`.

### Check and roll back

- Native status and logs use `npm run server:status` for the app and `npm run server:restart` for its usual restart. Reacher-only controls are `sudo bash scripts/server.sh reacher-status`, `reacher-logs`, `reacher-restart`, and `reacher-stop`.
- For the native release, prefix Docker commands with `sudo docker compose --env-file /opt/emn/shared/.env -f deployment/reacher/compose.production.yml` from the active release. For the Compose deployment, use `docker compose --profile reacher`. In either case `exec -T reacher wget -qO- http://127.0.0.1:8080/version` checks health, and `port reacher 8080` should report no mapping.
- From the Docker deployment's worker, run `docker compose exec -T worker node -e 'fetch("http://reacher:8080/version").then(async r => { if (!r.ok) process.exitCode=1; console.log(await r.text()); }).catch(() => { process.exitCode=1; })'`. The version route is public only within the network. Verification requests require the internal secret.
- Set `REACHER_CONTAINER` to the service container ID and `REACHER_HEALTH_IN_CONTAINER=1` for the diagnostic script on the server. Provide the confirmed sender and hostname via the process environment. Repeat the controlled SMTP source check after changes to routing or the assigned IP.
- For native rollback of only Reacher, set `OUTVEXA_REACHER_ENABLED=false` and use `reacher-stop`, or restore a prior pinned service from an existing release with `sudo bash /opt/emn/current/scripts/reacher-release.sh /opt/emn/releases/<prior-release> /opt/emn/shared/.env reconcile`. A failed native app health check rolls the app symlink back before the optional Reacher reconciliation runs.
- For the Compose deployment, stop only Reacher with `docker compose --profile reacher stop reacher`. Restore the previous pinned service definition and run `docker compose --profile reacher up -d --no-deps --wait reacher` when ready.

## Local evidence

The existing loopback container returned version `0.11.11`. It reached the sender MX on TCP 25 and completed greeting, EHLO, certificate-validated STARTTLS, and post-TLS EHLO. The container's observed HTTPS IPv4 was `103.59.75.152` and reverse lookup returned NXDOMAIN, so no matching forward-confirmed PTR was available. The candidate sender domain publishes MX, SPF, and DMARC. These checks did not establish SPF authorization for direct SMTP. The prior `hf@anchorandcrest.com` API result was `unknown` with the original default sender. No mailbox benchmark was run during this setup.

## SMTP identity hold and DNS plan

On 4 December 2026 IST, `reacher-local` was running on `127.0.0.1:8080`. The observed HTTPS IPv4, `103.59.75.152`, is inside the APNIC allocation `103.59.75.0/24` registered as `TATAPLAYBROADBAND-IN`. The address's PTR lookup returned NXDOMAIN. This identifies the registered broadband network for HTTPS. The SMTP source IP and the account's custom PTR eligibility remain unconfirmed. Ask Tata Play Broadband support whether the account can obtain a dedicated static address with custom PTR, whether direct outbound TCP 25 is permitted for no-message SMTP verification, and whether the same IP is used for both HTTPS and SMTP. [APNIC allocation](https://rdap.apnic.net/ip/103.59.75.152).

Use the existing Outvexa production server. Its hosting provider, SMTP egress IP, PTR capability, and direct SMTP policy must be checked on that server. The local broadband observation does not identify the production network.

| Record type | Owner or location | Value | When to publish |
| --- | --- | --- | --- |
| A | `smtp.elitegrowthnetworks.com.` in the domain DNS zone | Confirmed static SMTP egress IPv4 | Required for IPv4. Initial TTL 300 seconds if supported. |
| PTR | Reverse DNS control for that IPv4 at the IP provider | `smtp.elitegrowthnetworks.com.` | Required for IPv4. The reverse owner is the reversed IPv4 octets plus `.in-addr.arpa.`. |
| AAAA | `smtp.elitegrowthnetworks.com.` in the domain DNS zone | Confirmed static SMTP egress IPv6 | Only if the verifier actually uses that IPv6 route. |
| PTR | Reverse DNS control for that IPv6 at the IP provider | `smtp.elitegrowthnetworks.com.` | Required if using IPv6. The reverse owner is the reversed hexadecimal nibbles plus `.ip6.arpa.`. |

The hostname currently has no A or AAAA answer. It needs no MX to serve as EHLO. The envelope sender's domain keeps its own MX and authentication configuration. Have the domain admin review the existing single SPF policy for the confirmed egress IP before changing it. A hostname-specific SPF record is optional for the HELO identity, and DMARC/DKIM records do not establish PTR or mailbox existence.

1. From the intended container/network, connect to TCP 25 on an MX you control and confirm the peer IP in that server's connection logs. Close before any envelope commands.
2. Publish forward DNS for the confirmed address. Have the IP provider publish reverse DNS.
3. Check `dig +short -x <confirmed-ip>` for `smtp.elitegrowthnetworks.com.`. Check `dig +short A smtp.elitegrowthnetworks.com` or the corresponding AAAA query for the same address. Repeat from an independent resolver.
4. Keep the authenticated Compose service on hold until these agree and the provider has confirmed direct SMTP policy. The existing local container can remain in service during these checks.
