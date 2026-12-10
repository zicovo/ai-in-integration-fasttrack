#!/usr/bin/env bash
# Start the whole lab environment. Run it again any time; it only starts what is not running.
set -euo pipefail
cd "$(dirname "$0")"

if ! docker info >/dev/null 2>&1; then
  echo "Docker is not running. Start Docker Desktop, wait until it says it is running, and try again." >&2
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "Docker Compose is missing. Update Docker Desktop and try again." >&2
  exit 1
fi

# Rootless podman (and other non-default setups) expose the engine on a socket other than
# /var/run/docker.sock, which may not even be reachable. Mount the one the docker CLI talks to.
if [ -z "${LAB_DOCKER_SOCK:-}" ] && [[ "${DOCKER_HOST:-}" == unix://* ]]; then
  export LAB_DOCKER_SOCK="${DOCKER_HOST#unix://}"
fi

if [ -z "${LAB_USERNS+x}" ] && docker info 2>/dev/null | grep -qi 'rootless: true'; then
  export LAB_USERNS=keep-id
fi

PORT=8800
if [ -f labs/stack/.env ]; then
  p="$(sed -n 's/^LAB_PORTAL_PORT=\([0-9][0-9]*\).*/\1/p' labs/stack/.env | tail -1)"
  [ -n "$p" ] && PORT="$p"
fi

echo "Starting the lab environment. The first time this downloads and builds everything,"
echo "which takes 10 to 20 minutes. After that it takes about a minute."
echo
# A download that breaks halfway (a flaky connection, a VPN, a proxy) is the usual reason a start
# fails. What was downloaded is kept, so trying again continues where it stopped.
ok=0
for attempt in 1 2 3 4; do
  if docker compose -f labs/stack/docker-compose.yml up -d --wait; then ok=1; break; fi
  [ "$attempt" -lt 4 ] && { echo; echo "That attempt stopped halfway (often a broken download). Trying again in 10 seconds: attempt $((attempt + 1)) of 4."; sleep 10; }
done
if [ "$ok" -ne 1 ]; then
  echo
  echo "It still does not start. If the errors mention pulling or a download: check your connection,"
  echo "switch off VPN, and run this script again. Otherwise show the output to the trainer."
  exit 1
fi

cat <<MSG

  The lab environment is running.

      http://localhost:$PORT

  Open that address in your browser. Everything else happens there.
  To stop: ./stop.sh   (your work and your data are kept)

MSG
