#!/usr/bin/env bash
# Stop the lab environment. Your files, your key and the lab data are kept.
# To also throw the lab data away: ./stop.sh --wipe
set -euo pipefail
cd "$(dirname "$0")"
if [ "${1:-}" = "--wipe" ]; then
  docker compose -f labs/stack/docker-compose.yml --profile showcase down --volumes
else
  docker compose -f labs/stack/docker-compose.yml --profile showcase stop
fi
