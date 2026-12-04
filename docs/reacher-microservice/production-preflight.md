# Reacher production preflight

The local Docker engine is Docker Desktop and the local Outvexa configuration targets loopback. The repository defines both systemd/PM2 and Compose deployments. A verified production session is required to establish the running topology, effective environment, and SMTP egress.

## Read-only server inventory

Run in a confirmed production SSH session. Check the Outvexa worker itself because other sites may use Docker or PM2 on the same host.

```sh
sudo systemctl show emn-api emn-worker emn-web -p LoadState -p ActiveState -p MainPID -p WorkingDirectory
sudo readlink -f /opt/emn/current
sudo -u emn -H sh -c 'test -S "$HOME/.pm2/rpc.sock" && pm2 ls'
sudo docker context show
sudo docker version --format '{{.Server.Version}} {{.Server.Os}}/{{.Server.Arch}}'
sudo docker compose version
sudo docker ps --format '{{.Names}} project={{.Label "com.docker.compose.project"}} service={{.Label "com.docker.compose.service"}}'
```

For a Compose worker, get the actual project and file paths. These labels are Docker metadata and contain no environment values.

```sh
sudo docker inspect <worker-container> --format '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.project.working_dir"}} {{index .Config.Labels "com.docker.compose.project.config_files"}}'
sudo docker inspect <worker-container> --format '{{range $name, $details := .NetworkSettings.Networks}}{{println $name}}{{end}}'
```

For an existing Reacher container:

```sh
sudo docker inspect <reacher-container> --format '{{.State.Status}} {{json .NetworkSettings.Ports}} {{range $name, $details := .NetworkSettings.Networks}}{{println $name}}{{end}}'
sudo docker exec <reacher-container> wget -qO- -T 5 http://127.0.0.1:8080/version
```

Compare the worker and Reacher networks. In the repository's Compose topology, the worker resolves `reacher` over the internal bridge and connects to TCP 8080. Reacher has a separate bridge with gateway priority for outbound traffic. The native host worker has no Docker service DNS, and the release hook provides no host-side port or proxy. Native deployment can host and diagnose Reacher today. Future native provider activation requires the transport to be explicitly designed and tested.

## Verify secret handling without printing the value

Compose interpolates `RCH__HEADER_SECRET` from the shell or selected environment file and injects it into Reacher. Reacher checks `x-reacher-secret` on verification requests. GET /version is a liveness endpoint. The native deploy uses `/opt/emn/shared/.env`. For Compose, use the environment file selected by the actual deploy command. Verify its owner and mode, and check only for presence of a value:

```sh
ENV_FILE=/opt/emn/shared/.env  # replace for the confirmed Compose deployment
sudo stat -Lc '%a %U:%G %n' "$ENV_FILE"
sudo grep -Eq '^[[:space:]]*RCH__HEADER_SECRET=[[:space:]]*[^[:space:]#]' "$ENV_FILE" \
  && echo 'Reacher secret configured in file' || echo 'Reacher secret absent from file'
sudo docker exec <reacher-container> sh -ec 'test -n "$RCH__HEADER_SECRET" && echo "Reacher secret present in container"'
```

Provision a random 32-byte secret in the protected, untracked production environment once deployment is authorized. A shared app environment file can expose the value to other services that consume that file, and Docker administrators can read container environment values. Before worker integration, scope secret delivery to Reacher and its intended caller if the shared-file exposure is unacceptable. Use `docker compose config --quiet` to validate without dumping interpolated secrets. Keep the secret out of logs, shell arguments, and the repository.

## Existing container diagnostics

These commands only inspect an existing process and open diagnostic connections. Run from the checkout/release containing the diagnostic script. They do not make any verification request.

```sh
cd /opt/emn/current   # use the confirmed Compose working directory if different
export REACHER_CONTAINER=<reacher-container>
sudo docker exec "$REACHER_CONTAINER" nc -zvw 6 mx01.elitegrowthnetworks.com 25
sudo env REACHER_CONTAINER="$REACHER_CONTAINER" REACHER_HEALTH_IN_CONTAINER=1 \
  RCH__FROM_EMAIL=arjun@elitegrowthnetworks.com \
  node deployment/reacher/diagnose.mjs
```

The diagnostic reports HTTPS IP separately from the SMTP greeting, EHLO, and certificate-validated STARTTLS. Confirm the actual SMTP source IP from a connection to an MX you control and correlate its peer IP with the server logs. When a confirmed hostname is available, pass it as `RCH__HELLO_NAME` to repeat the handshake under that identity. Check:

```sh
dig +short -x <confirmed-smtp-source-ip>
dig +short A <confirmed-ptr-hostname>
dig +short AAAA <confirmed-ptr-hostname>
dig +short MX elitegrowthnetworks.com
dig +short TXT elitegrowthnetworks.com
dig +short TXT _dmarc.elitegrowthnetworks.com
```

The forward lookup must include the same SMTP source address. DNS TXT presence alone does not establish SPF authorization. If Reacher does not exist in production, its actual bridge route remains unverified. A temporary network-equivalent container would create Docker resources, so it is excluded from the read-only audit and requires a separately authorized preflight. The runbook documents that procedure.

For an already-running Compose worker and Reacher, check internal connectivity with:

```sh
sudo docker exec <worker-container> node -e 'fetch("http://reacher:8080/version",{signal:AbortSignal.timeout(5000)}).then(async r => { if (!r.ok) throw Error("HTTP " + r.status); console.log(await r.text()); }).catch(e => { console.error(e.message); process.exitCode=1; })'
```

## Deployment checklist and independent rollback

- Confirm the live release, process manager or Compose project, Docker context/architecture, and applicable environment file.
- Validate the same release's Compose file using `config --quiet`. Confirm the internal bridge, egress route, absence of published Reacher ports, limits, health check, and restart policy.
- Require a confirmed SMTP source IP, TCP 25, matching PTR and forward DNS, a controlled sender domain, and a successful greeting/EHLO/STARTTLS. Confirm the provider allows direct SMTP.
- Confirm a private secret is available and test an unauthenticated verification request with an empty email body only if the service is already running. It should be rejected by authentication. Keep the Outvexa provider adapter inactive.
- After explicit deployment approval, use the normal release process. In Compose enable the `reacher` profile. For native deploy use the shared environment flag. Confirm app health and Reacher health separately.
- Native Reacher-only stop, from the active release: `sudo bash scripts/server.sh reacher-stop`. Compose Reacher-only stop, with the active project and environment: `sudo docker compose --profile reacher stop reacher`. Both target the Reacher service. Do not use project-wide `down` for rollback.
- A native release can reconcile an earlier pinned Reacher definition using `sudo bash /opt/emn/current/scripts/reacher-release.sh /opt/emn/releases/<prior-release> /opt/emn/shared/.env reconcile` with the release's Node available. It reuses the current shared environment, so independently restore compatible Reacher settings if needed. An older release without the service definition supports only stopping it. In Compose, apply a known-good service definition via `up -d --no-deps --wait reacher` under the active project. No application or database rollback is needed for a Reacher-only stop.
