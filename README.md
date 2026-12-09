# AI in Integration: hands-on labs

One command starts a complete lab environment on your laptop. After that, everything happens in
one web page: the steps, the buttons that run them, your results, an editor with a terminal, and
an assistant that answers through the same model gateway you learn to govern.

## What you need

- Docker Desktop (Windows, macOS) or Docker Engine with Compose (Linux), running.
- About 8 GB of free memory and 10 GB of free disk.
- Git, and an internet connection.
- Your personal model key, from the mail you received.

## Start

    git clone https://github.com/zicovo/ai-in-integration-fasttrack.git
    cd ai-in-integration-fasttrack

| | |
|---|---|
| Windows (PowerShell) | `.\start.ps1` |
| macOS, Linux, WSL, Git Bash | `./start.sh` |

The first start downloads and builds everything, which takes 10 to 20 minutes. Do it before
the session. Later starts take about a minute.

When it says the environment is running, open **http://localhost:8800**. The page asks for your
key once, checks it, and you are ready.

If PowerShell refuses to run the script, run this once and try again:
`Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass`

## What you get

| Tab | What it is |
|---|---|
| Guide | The labs, step by step. Buttons run each command and keep the result on the page. |
| Editor and terminal | VS Code in your browser, on the lab network, with this repository open. |
| Lab browser | A browser inside the lab network, for the product consoles (identity provider, trace viewer, workflow engine). |
| Status | Every component with a light, and its log. |
| Assistant | A chat that sees your step, your results and your stack. It gives hints first. |

Today's three labs are `one-governed-call`, `block-the-call` and `break-it-then-fix-it`. Six
more are there as free space.

## Stop

`./stop.sh` or `.\stop.ps1`. Your files, your key and the lab data are kept. Add `--wipe`
(`-Wipe` in PowerShell) to throw the lab data away too.

## If something is off

- **A port is taken.** Copy `labs/stack/.env.example` to `labs/stack/.env`, change
  `LAB_PORTAL_PORT`, `LAB_EDITOR_PORT` or `LAB_BROWSER_PORT`, and start again.
- **The start script stops on a download error** (`failed to copy`, `EOF`, `TLS handshake timeout`). That is the connection, not the lab. The script retries by itself; if it gives up, switch off VPN and run it again. It continues where it stopped.
- **A light is red on the Status tab.** Open its log there, or ask the assistant to diagnose.
- **The key is refused.** Open "Key" at the top right and paste it again, without spaces.

The portal, the editor and the lab browser listen on your own laptop only (127.0.0.1). The lab
passwords in this repository are fixtures for a stack that is not reachable from outside.
