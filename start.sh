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

PORT=8800
if [ -f labs/stack/.env ]; then
  p="$(sed -n 's/^LAB_PORTAL_PORT=\([0-9][0-9]*\).*/\1/p' labs/stack/.env | tail -1)"
  [ -n "$p" ] && PORT="$p"
fi

echo "Starting the lab environment. The first time this downloads and builds everything,"
echo "which takes 10 to 20 minutes. After that it takes about a minute."
echo
docker compose -f labs/stack/docker-compose.yml up -d --wait

cat <<MSG

  The lab environment is running.

      http://localhost:$PORT

  Open that address in your browser. Everything else happens there.
  To stop: ./stop.sh   (your work and your data are kept)

MSG
