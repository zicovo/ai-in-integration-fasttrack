#!/usr/bin/env bash
# Start the workspace: join the Docker socket's group, trust the lab's certificate authority, then
# run the browser editor and the lab portal as the unprivileged user.
set -u

USERNAME=vscode
REPO=/workspaces/labs

# The socket belongs to whatever group the host gave it. Join that group rather than opening the
# socket to everyone.
if [ -S /var/run/docker.sock ]; then
  gid="$(stat -c %g /var/run/docker.sock)"
  group="$(getent group "$gid" | cut -d: -f1)"
  if [ -z "$group" ]; then group=dockerhost; groupadd -g "$gid" "$group"; fi
  usermod -aG "$group" "$USERNAME"
fi

# https without --insecure, for curl and for Python.
if [ -s /etc/aquaflux/tls/ca.crt ]; then
  cp /etc/aquaflux/tls/ca.crt /usr/local/share/ca-certificates/aquaflux-ca.crt
  update-ca-certificates >/dev/null 2>&1
fi

mkdir -p /home/$USERNAME/.local/share/code-server/User "$REPO/labs/stack/.portal"
cat > /home/$USERNAME/.local/share/code-server/User/settings.json <<'JSON'
{
  "workbench.startupEditor": "none",
  "workbench.colorTheme": "Default Dark Modern",
  "terminal.integrated.defaultProfile.linux": "bash",
  "files.eol": "\n",
  "security.workspace.trust.enabled": false,
  "telemetry.telemetryLevel": "off",
  "editor.minimap.enabled": false,
  "chat.disableAIFeatures": true,
  "chat.commandCenter.enabled": false,
  "workbench.secondarySideBar.defaultVisibility": "hidden",
  "git.openRepositoryInParentFolders": "never",
  "extensions.ignoreRecommendations": true,
  "files.exclude": {"**/__pycache__": true, "**/.portal": true}
}
JSON
chown -R $USERNAME:$USERNAME /home/$USERNAME "$REPO/labs/stack/.portal" 2>/dev/null

run_as() { setpriv --reuid="$USERNAME" --regid="$USERNAME" --init-groups env HOME=/home/$USERNAME USER=$USERNAME "$@"; }

run_as code-server --bind-addr 0.0.0.0:8801 --auth none --disable-telemetry --disable-update-check \
  --disable-getting-started-override "$REPO" >/tmp/code-server.log 2>&1 &

cd "$REPO/labs/stack/portal"
exec setpriv --reuid="$USERNAME" --regid="$USERNAME" --init-groups env HOME=/home/$USERNAME USER=$USERNAME \
  python3 -m uvicorn app:app --host 0.0.0.0 --port 8800 --log-level warning
