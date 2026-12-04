#!/usr/bin/env bash
# Optional container lifecycle for the systemd/PM2 release deploy.
set -euo pipefail

release="${1:?pass the release directory}"
env_file="${2:?pass the shared environment file}"
action="${3:?pass reconcile, restart, stop, status, or logs}"
node_bin="${EMN_NODE_BIN:-node}"
compose=(docker compose --env-file "$env_file" -f "$release/deployment/reacher/compose.production.yml")
enabled="$("$node_bin" -e 'const { parseEnv } = require("node:util"); const { readFileSync } = require("node:fs"); process.stdout.write(parseEnv(readFileSync(process.argv[1], "utf8")).OUTVEXA_REACHER_ENABLED === "true" ? "true" : "false")' "$env_file")"

case "$action" in
  reconcile|restart)
    if [[ "$enabled" != true ]]; then
      if command -v docker >/dev/null && [[ -n "$("${compose[@]}" ps -q reacher)" ]]; then
        "${compose[@]}" stop reacher
      fi
      exit 0
    fi
    command -v docker >/dev/null || { echo 'Reacher enabled, but Docker is unavailable' >&2; exit 1; }
    "$node_bin" -e '
      const settings = require("node:util").parseEnv(require("node:fs").readFileSync(process.argv[1], "utf8"));
      const hostname = settings.RCH__HELLO_NAME;
      if (!hostname || !/^(?:[a-z0-9-]+\.)+[a-z0-9-]+\.?$/i.test(hostname) || /(?:^|\.)localhost\.?$/i.test(hostname) || !settings.RCH__HEADER_SECRET?.trim() || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(settings.RCH__FROM_EMAIL ?? "")) {
        console.error("Reacher needs RCH__HELLO_NAME (the server hostname with reverse DNS), RCH__FROM_EMAIL and RCH__HEADER_SECRET in the shared .env");
        process.exit(1);
      }
    ' "$env_file"
    "${compose[@]}" config --quiet
    "${compose[@]}" up -d --no-deps --wait --wait-timeout 60 reacher
    if [[ "$action" == restart ]]; then "${compose[@]}" restart reacher; fi
    ;;
  stop) "${compose[@]}" stop reacher ;;
  status) "${compose[@]}" ps -a reacher ;;
  logs) "${compose[@]}" logs --tail 100 reacher ;;
  *) exit 2 ;;
esac
