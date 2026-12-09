"""The lab portal: the one page a participant works in.

It serves the labs (one YAML file each, in labs/), runs their commands in this container, keeps
the results, edits lab files, shows what is running, and hosts an assistant that answers through
the same model gateway the labs use.

It runs inside `workspace`, as the unprivileged user, and is published on the laptop's loopback
address only: it executes commands, so it must never be reachable from the network.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import signal
import socket
import time
from pathlib import Path
from typing import Any, AsyncIterator

import httpx
import markdown as md_lib
import yaml
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
LABS_DIR = REPO / "labs"
STACK = LABS_DIR / "stack"
LAB_FILES = HERE / "labs"
STATE_DIR = STACK / ".portal"
STATE_FILE = STATE_DIR / "state.json"
ORIGINALS = STATE_DIR / "originals"
ENV_FILE = STACK / ".env"
COMPOSE = ["docker", "compose", "-f", str(STACK / "docker-compose.yml")]

GATEWAY = "https://models.aquaflux.internal:4000"
GATEWAY_KEY = os.environ.get("LAB_GATEWAY_KEY", "sk-aquaflux-lab")
ASSISTANT_MODEL = "aquaflux-assistant"
UPSTREAM_BASE = "https://apim-hi-dev-swc-001.azure-api.net/aiacademy"
UPSTREAM_DEPLOYMENT = "DeepSeek-V4-Flash"
UPSTREAM_VERSION = "2024-10-21"

CORE_ORDER = ["one-governed-call", "block-the-call", "break-it-then-fix-it"]
EXTRA_ORDER = [
    "expose-one-operation",
    "carry-the-authority",
    "reconstruct-one-transaction",
    "survive-the-crash",
    "index-the-manuals",
    "ground-the-answer",
]

app = FastAPI(title="Aquaflux lab portal", docs_url=None, redoc_url=None)
state_lock = asyncio.Lock()


# ----------------------------------------------------------------------------- state

def load_state() -> dict:
    try:
        return json.loads(STATE_FILE.read_text())
    except Exception:
        return {}


def save_state(state: dict) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    tmp = STATE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=1))
    tmp.replace(STATE_FILE)


async def update_state(fn) -> dict:
    async with state_lock:
        state = load_state()
        fn(state)
        save_state(state)
        return state


# ----------------------------------------------------------------------------- labs

MD_FIELDS = {"md", "story", "debrief", "front", "back", "intro", "look_for", "pass", "fail", "question", "summary"}


def render_md(text: str) -> str:
    return md_lib.markdown(str(text), extensions=["fenced_code", "tables", "sane_lists"])


def with_html(node: Any) -> Any:
    """Add `<field>_html` beside every markdown field, all the way down."""
    if isinstance(node, list):
        return [with_html(n) for n in node]
    if isinstance(node, dict):
        out = {}
        for key, value in node.items():
            out[key] = with_html(value)
            if key in MD_FIELDS and isinstance(value, str):
                out[key + "_html"] = render_md(value)
        return out
    return node


def read_lab(lab_id: str) -> dict:
    if not re.fullmatch(r"[a-z0-9-]+", lab_id):
        raise HTTPException(404, "no such lab")
    path = LAB_FILES / f"{lab_id}.yaml"
    if not path.exists():
        raise HTTPException(404, "no such lab")
    lab = yaml.safe_load(path.read_text())
    lab["id"] = lab_id
    return lab


def all_labs() -> list[dict]:
    found = {p.stem for p in LAB_FILES.glob("*.yaml")}
    order = [i for i in CORE_ORDER + EXTRA_ORDER if i in found] + sorted(found - set(CORE_ORDER + EXTRA_ORDER))
    labs = []
    for lab_id in order:
        try:
            lab = read_lab(lab_id)
        except Exception as exc:  # a broken file must not take the page down
            labs.append({"id": lab_id, "title": lab_id, "error": str(exc), "steps": []})
            continue
        labs.append(
            {
                "id": lab_id,
                "title": lab.get("title", lab_id),
                "minutes": lab.get("minutes"),
                "summary": lab.get("summary", ""),
                "extra": bool(lab.get("extra")) or lab_id not in CORE_ORDER,
                "steps": [{"id": s.get("id"), "title": s.get("title")} for s in lab.get("steps", [])],
            }
        )
    return labs


def find_block(lab: dict, block_id: str) -> tuple[dict, dict]:
    for step in lab.get("steps", []):
        for block in step.get("blocks", []):
            if block.get("id") == block_id:
                return step, block
    raise HTTPException(404, f"no block {block_id}")


@app.get("/api/ping")
def ping() -> dict:
    return {"ok": True}


@app.get("/api/config")
def config() -> dict:
    return {
        "editor_port": int(os.environ.get("LAB_EDITOR_PORT", "8801")),
        "browser_port": int(os.environ.get("LAB_BROWSER_PORT", "8802")),
        "repo": str(REPO),
    }


@app.get("/api/labs")
def labs() -> list[dict]:
    return all_labs()


@app.get("/api/labs/{lab_id}")
def lab(lab_id: str) -> dict:
    return with_html(read_lab(lab_id))


@app.get("/api/state")
def get_state() -> dict:
    return load_state()


@app.post("/api/state/note")
async def set_note(request: Request) -> dict:
    body = await request.json()
    await update_state(lambda s: s.setdefault("notes", {}).setdefault(body["lab"], {}).__setitem__(body["id"], body["text"]))
    return {"ok": True}


@app.post("/api/state/done")
async def set_done(request: Request) -> dict:
    body = await request.json()
    await update_state(lambda s: s.setdefault("done", {}).setdefault(body["lab"], {}).__setitem__(body["step"], bool(body["done"])))
    return {"ok": True}


@app.post("/api/state/reset")
async def reset_lab_state(request: Request) -> dict:
    body = await request.json()

    def clear(s: dict) -> None:
        for key in ("done", "runs", "checks", "prepared"):
            s.get(key, {}).pop(body["lab"], None)

    await update_state(clear)
    return {"ok": True}


# ----------------------------------------------------------------------------- running commands

def child_env(extra: dict | None = None) -> dict:
    env = dict(os.environ)
    env.update({"TERM": "dumb", "PYTHONUNBUFFERED": "1", "PAGER": "cat", "GIT_PAGER": "cat"})
    for key, value in (extra or {}).items():
        if re.fullmatch(r"[A-Z][A-Z0-9_]*", key):
            env[key] = str(value)
    return env


async def stream_command(cmd: str, cwd: Path, env: dict, timeout: int = 300) -> AsyncIterator[tuple[str, Any]]:
    """Yield ('out', text) chunks and finally ('exit', code)."""
    proc = await asyncio.create_subprocess_exec(
        "bash", "-c", cmd,
        cwd=str(cwd), env=env,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
        stdin=asyncio.subprocess.DEVNULL, start_new_session=True,
    )
    deadline = time.monotonic() + timeout
    try:
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise asyncio.TimeoutError
            chunk = await asyncio.wait_for(proc.stdout.read(4096), timeout=remaining)
            if not chunk:
                break
            yield "out", chunk.decode("utf-8", "replace")
        code = await proc.wait()
        yield "exit", code
    except asyncio.TimeoutError:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        yield "out", f"\n[stopped after {timeout} seconds]\n"
        yield "exit", 124
    except asyncio.CancelledError:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        raise


def ndjson(kind: str, **fields) -> bytes:
    return (json.dumps({"type": kind, **fields}) + "\n").encode()


def lab_cwd(lab_id: str, block: dict) -> Path:
    rel = block.get("cwd") or f"labs/{lab_id}"
    path = (REPO / rel).resolve()
    if not str(path).startswith(str(REPO)) or not path.is_dir():
        path = STACK
    return path


def record_run(lab_id: str, block_id: str, kind: str, inputs: dict, code: int, output: str, keep: int) -> None:
    state = load_state()
    runs = state.setdefault("runs", {}).setdefault(lab_id, {}).setdefault(block_id, [])
    runs.append({"ts": int(time.time()), "inputs": inputs, "code": code, "output": output[-20000:]})
    del runs[:-keep]
    if kind == "check":
        state.setdefault("checks", {}).setdefault(lab_id, {})[block_id] = code == 0
    save_state(state)


@app.post("/api/run")
async def run(request: Request) -> StreamingResponse:
    body = await request.json()
    lab_id, block_id = body["lab"], body["block"]
    lab_doc = read_lab(lab_id)
    _, block = find_block(lab_doc, block_id)
    kind = block.get("type")
    inputs: dict = {}
    if kind == "edit":
        cmd = (block.get("run") or {}).get("cmd")
    else:
        cmd = block.get("cmd")
    if kind == "experiment":
        allowed = {i["name"] for i in block.get("inputs", [])}
        inputs = {k: str(v) for k, v in (body.get("inputs") or {}).items() if k in allowed}
    if not cmd:
        raise HTTPException(400, "this block has nothing to run")
    cwd = lab_cwd(lab_id, block)
    keep = 4 if kind == "experiment" else 1

    async def gen() -> AsyncIterator[bytes]:
        collected: list[str] = []
        code = 1
        async for what, value in stream_command(cmd, cwd, child_env(inputs), int(block.get("timeout", 300))):
            if what == "out":
                collected.append(value)
                yield ndjson("out", data=value)
            else:
                code = value
        async with state_lock:
            record_run(lab_id, block_id, kind, inputs, code, "".join(collected), keep)
        yield ndjson("exit", code=code)

    return StreamingResponse(gen(), media_type="application/x-ndjson")


@app.post("/api/labs/{lab_id}/prepare")
async def prepare(lab_id: str) -> StreamingResponse:
    read_lab(lab_id)

    async def gen() -> AsyncIterator[bytes]:
        code = 1
        async for what, value in stream_command(f"./smoke.sh {lab_id}", STACK, child_env(), 600):
            if what == "out":
                yield ndjson("out", data=value)
            else:
                code = value
        if code == 0:
            await update_state(lambda s: s.setdefault("prepared", {}).__setitem__(lab_id, int(time.time())))
        yield ndjson("exit", code=code)

    return StreamingResponse(gen(), media_type="application/x-ndjson")


# ----------------------------------------------------------------------------- files

def safe_path(rel: str) -> Path:
    path = (REPO / rel).resolve()
    if not str(path).startswith(str(LABS_DIR.resolve()) + os.sep):
        raise HTTPException(403, "only files under labs/ can be opened here")
    if path.name == ".env" or ".portal" in path.parts:
        raise HTTPException(403, "that file is not available here")
    return path


@app.get("/api/file")
def get_file(path: str) -> dict:
    target = safe_path(path)
    if not target.is_file():
        raise HTTPException(404, f"no file at {path}")
    original = ORIGINALS / path
    return {"path": path, "content": target.read_text(errors="replace"), "changed": original.exists() and original.read_text(errors="replace") != target.read_text(errors="replace")}


@app.put("/api/file")
async def put_file(request: Request) -> dict:
    body = await request.json()
    target = safe_path(body["path"])
    original = ORIGINALS / body["path"]
    if not original.exists() and target.exists():
        original.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(target, original)
    target.write_text(body["content"].replace("\r\n", "\n"))
    return {"ok": True, "changed": original.exists() and original.read_text(errors="replace") != target.read_text(errors="replace")}


@app.post("/api/file/reset")
async def reset_file(request: Request) -> dict:
    body = await request.json()
    target = safe_path(body["path"])
    original = ORIGINALS / body["path"]
    if original.exists():
        shutil.copy2(original, target)
    return {"path": body["path"], "content": target.read_text(errors="replace")}


@app.post("/api/open-in-editor")
async def open_in_editor(request: Request) -> dict:
    """Best effort: ask the running editor to open a file."""
    body = await request.json()
    target = safe_path(body["path"])
    try:
        proc = await asyncio.create_subprocess_exec(
            "code-server", "--reuse-window", str(target),
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
        )
        await asyncio.wait_for(proc.wait(), timeout=8)
    except Exception:
        pass
    return {"ok": True}


# ----------------------------------------------------------------------------- status

COMPONENTS = [
    # id, label, group, kind, target
    ("models", "Model gateway", "control", "http", f"{GATEWAY}/health/liveliness"),
    ("tools", "Tool gateway", "control", "http", "https://tools.aquaflux.internal:4444/version"),
    ("policy", "Policy engine", "control", "http", "https://policy.aquaflux.internal:8181/health"),
    ("approvals", "Approval service", "control", "http", "https://approvals.aquaflux.internal/health"),
    ("identity", "Identity provider", "control", "http", "https://idp.aquaflux.internal/realms/aquaflux/.well-known/openid-configuration"),
    ("hosted-model", "Hosted model", "behind", "model", ""),
    ("collections-tools", "Collections tools", "behind", "anyhttp", "http://collections-tools:8852/mcp"),
    ("mdm", "Meter data", "behind", "http", "https://mdm.aquaflux.internal/health"),
    ("cis", "Customer information", "behind", "http", "https://cis.aquaflux.internal/health"),
    ("wom", "Work orders", "behind", "http", "https://wom.aquaflux.internal/health"),
    ("telemetry", "Traces and audit", "evidence", "http", "https://traces.aquaflux.internal:16686/"),
    ("workflow", "Workflow engine", "evidence", "http", "https://workflow.aquaflux.internal:8233/api/v1/namespaces"),
    ("db", "Database", "evidence", "tcp", "db.aquaflux.internal:5432"),
    ("vectors", "Vector engine", "evidence", "http", "https://vectors.aquaflux.internal:6333/healthz"),
    ("browser", "Lab browser", "tools", "anyhttp", "http://browser:5800/"),
    ("editor", "Editor", "tools", "anyhttp", "http://localhost:8801/healthz"),
]

model_check: dict = {"ts": 0.0, "ok": False, "detail": "not checked yet"}


def env_values() -> dict:
    values = {}
    if ENV_FILE.exists():
        for line in ENV_FILE.read_text().splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                key, _, value = line.partition("=")
                values[key.strip()] = value.strip()
    return values


async def check_model(client: httpx.AsyncClient, force: bool = False) -> dict:
    if not env_values().get("AZURE_API_KEY"):
        return {"ok": False, "detail": "no key yet", "need_key": True}
    age = time.monotonic() - model_check["ts"]
    if not force and ((model_check["ok"] and age < 180) or (not model_check["ok"] and age < 15)):
        return {"ok": model_check["ok"], "detail": model_check["detail"]}
    try:
        r = await client.post(
            f"{GATEWAY}/v1/chat/completions",
            headers={"Authorization": f"Bearer {GATEWAY_KEY}"},
            json={"model": ASSISTANT_MODEL, "messages": [{"role": "user", "content": "Say ok."}], "max_tokens": 3},
            timeout=40,
        )
        if r.status_code == 200:
            ok, detail = True, "answers through the gateway"
        else:
            text = r.text
            if "401" in text or "Access denied" in text or "AuthenticationError" in text:
                detail = "the key was refused"
            elif "429" in text:
                ok_detail = "busy (rate limit), try again in a minute"
                detail = ok_detail
            else:
                detail = f"HTTP {r.status_code}"
            ok = False
    except Exception as exc:
        ok, detail = False, f"no answer ({type(exc).__name__})"
    model_check.update(ts=time.monotonic(), ok=ok, detail=detail)
    return {"ok": ok, "detail": detail}


async def check_component(client: httpx.AsyncClient, comp: tuple) -> dict:
    cid, label, group, kind, target = comp
    result = {"id": cid, "label": label, "group": group, "ok": False, "detail": ""}
    try:
        if kind == "model":
            result.update(await check_model(client))
        elif kind == "tcp":
            host, port = target.split(":")
            loop = asyncio.get_running_loop()
            await asyncio.wait_for(loop.run_in_executor(None, lambda: socket.create_connection((host, int(port)), 3).close()), 4)
            result.update(ok=True, detail="accepting connections")
        else:
            r = await client.get(target, timeout=5)
            good = r.status_code < 500 if kind == "anyhttp" else r.status_code < 400
            result.update(ok=good, detail="up" if good else f"HTTP {r.status_code}")
    except Exception as exc:
        result.update(ok=False, detail=f"no answer ({type(exc).__name__})")
    return result


@app.get("/api/status")
async def status(force: int = 0) -> dict:
    async with httpx.AsyncClient(follow_redirects=True) as client:
        if force:
            model_check["ts"] = 0.0
        results = await asyncio.gather(*(check_component(client, c) for c in COMPONENTS))
    need_key = any(r.get("need_key") for r in results)
    return {"components": results, "need_key": need_key, "all_ok": all(r["ok"] for r in results)}


@app.get("/api/logs/{service}")
async def logs(service: str, lines: int = 80) -> dict:
    if not re.fullmatch(r"[a-z-]+", service):
        raise HTTPException(400, "bad service name")
    proc = await asyncio.create_subprocess_exec(
        *COMPOSE, "logs", "--no-color", "--tail", str(min(lines, 400)), service,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
    )
    out, _ = await asyncio.wait_for(proc.communicate(), 20)
    return {"service": service, "log": out.decode("utf-8", "replace")[-30000:]}


# ----------------------------------------------------------------------------- the key

@app.post("/api/key")
async def set_key(request: Request) -> StreamingResponse:
    body = await request.json()
    key = re.sub(r"\s+", "", body.get("key", ""))

    async def gen() -> AsyncIterator[bytes]:
        if not re.fullmatch(r"[A-Za-z0-9]{20,80}", key):
            yield ndjson("error", message="That does not look like a key. Paste the key from your mail, nothing else.")
            return
        yield ndjson("step", message="Checking the key with the hosted model...")
        try:
            async with httpx.AsyncClient() as client:
                r = await client.post(
                    f"{UPSTREAM_BASE}/openai/deployments/{UPSTREAM_DEPLOYMENT}/chat/completions",
                    params={"api-version": UPSTREAM_VERSION},
                    headers={"api-key": key},
                    json={"messages": [{"role": "user", "content": "Say ok."}], "max_tokens": 3},
                    timeout=60,
                )
        except Exception as exc:
            yield ndjson("error", message=f"Could not reach the hosted model ({type(exc).__name__}). Is the laptop online?")
            return
        if r.status_code in (401, 403):
            yield ndjson("error", message="The hosted model refused this key. Check for a missing character, or ask the trainer for a spare.")
            return
        if r.status_code not in (200, 429):
            yield ndjson("error", message=f"The hosted model answered HTTP {r.status_code}: {r.text[:200]}")
            return

        lines = []
        if ENV_FILE.exists():
            lines = [l for l in ENV_FILE.read_text().splitlines() if not l.startswith("AZURE_API_KEY=")]
        lines.append(f"AZURE_API_KEY={key}")
        ENV_FILE.write_text("\n".join(lines) + "\n")
        os.chmod(ENV_FILE, 0o600)
        yield ndjson("step", message="Key accepted. Restarting the model gateway with it (about 30 seconds)...")

        code = 1
        async for what, value in stream_command(
            " ".join(COMPOSE) + " up -d --force-recreate --no-deps --wait seed models 2>&1 | tail -5", STACK, child_env(), 240
        ):
            if what == "exit":
                code = value
        if code != 0:
            yield ndjson("error", message="The model gateway did not restart. Run the start script again and reload this page.")
            return
        model_check["ts"] = 0.0
        async with httpx.AsyncClient() as client:
            for _ in range(20):
                result = await check_model(client, force=True)
                if result["ok"]:
                    break
                await asyncio.sleep(3)
        if result["ok"]:
            yield ndjson("done", message="The model answers through your gateway. You are ready.")
        else:
            yield ndjson("error", message=f"The gateway restarted, but the model check says: {result['detail']}.")

    return StreamingResponse(gen(), media_type="application/x-ndjson")


# ----------------------------------------------------------------------------- the assistant

ASSISTANT_RULES = """You are the lab assistant in the Aquaflux lab portal, for a hands-on training "AI in integration" \
given to experienced integration engineers (API management, ESB, iPaaS). You run through the same model gateway \
the labs use, under the model name aquaflux-assistant.

How to help:
- Be concrete and brief. Answer in the language the participant writes in (English or Dutch).
- You are a coach, not an answer key. When they are stuck on a task, first give a hint or a question that moves \
them one step. Give the full solution only when they ask for it plainly ("show me the solution", "geef de oplossing").
- When they ask about their setup or an error, look before you answer: use your tools to read the file, the status \
or the service log. Never guess what a file contains.
- Relate things to what they know: gateways, policies, tokens, contracts, idempotency, observability.
- Encourage experiments: suggest one variation worth trying when it fits.
- You can read, not change. You cannot run lab commands or edit files; tell them which button or command does it.
- Use Markdown. Keep code blocks short.

The stack ("Aquaflux", a fictional water utility): systems of record mdm (meter data), cis (customer information), \
wom (work orders); a model gateway (models.aquaflux.internal:4000, model names aquaflux-default and aquaflux-alt, \
bearer key in $LAB_GATEWAY_KEY); a tool gateway for MCP servers (tools.aquaflux.internal:4444); a policy engine \
(OPA, policy.aquaflux.internal:8181); an approval service; an identity provider (Keycloak, idp.aquaflux.internal); \
traces (Jaeger), an OpenTelemetry collector, a workflow engine (Temporal), PostgreSQL with pgvector, Qdrant. \
The `aqx` command wraps common actions (aqx help). Lab files live under labs/<lab-name>/; shared scripts under labs/stack/. \
The portal has tabs: Guide (the steps), Editor (VS Code with a terminal), Lab browser (a browser on the lab network \
for the product consoles), Status."""

TOOLS = [
    {"type": "function", "function": {
        "name": "read_file", "description": "Read a text file of the lab repository. Path is relative to the repository root and must be under labs/.",
        "parameters": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}}},
    {"type": "function", "function": {
        "name": "list_dir", "description": "List a directory of the lab repository, relative to the repository root, under labs/.",
        "parameters": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}}},
    {"type": "function", "function": {
        "name": "stack_status", "description": "Which components of the lab stack are up, and whether the hosted model answers.",
        "parameters": {"type": "object", "properties": {}}}},
    {"type": "function", "function": {
        "name": "service_logs", "description": "The last lines of one service's log. Services: models, seed, tools, policy, approvals, collections-tools, identity, mdm, cis, wom, db, vectors, collector, traces, telemetry-seed, workflow, ingress, browser, workspace.",
        "parameters": {"type": "object", "properties": {"service": {"type": "string"}, "lines": {"type": "integer"}}, "required": ["service"]}}},
    {"type": "function", "function": {
        "name": "http_get", "description": "GET a URL inside the lab network (host must end in aquaflux.internal), for example a health endpoint, the gateway's decision log or a work order.",
        "parameters": {"type": "object", "properties": {"url": {"type": "string"}}, "required": ["url"]}}},
    {"type": "function", "function": {
        "name": "last_output", "description": "The most recent output of a run, check or experiment block in the current lab, by block id.",
        "parameters": {"type": "object", "properties": {"block": {"type": "string"}}, "required": ["block"]}}},
]


async def call_tool(name: str, args: dict, lab_id: str | None) -> str:
    try:
        if name == "read_file":
            path = safe_path(args.get("path", ""))
            if not path.is_file():
                return f"no file at {args.get('path')}"
            return path.read_text(errors="replace")[:16000]
        if name == "list_dir":
            path = (REPO / args.get("path", "labs")).resolve()
            if not str(path).startswith(str(LABS_DIR.resolve())) or not path.is_dir():
                return "no such directory under labs/"
            return "\n".join(sorted(p.name + ("/" if p.is_dir() else "") for p in path.iterdir() if not p.name.startswith(".")))[:6000]
        if name == "stack_status":
            result = await status()
            return "\n".join(f"{c['label']} ({c['id']}): {'up' if c['ok'] else 'DOWN'} - {c['detail']}" for c in result["components"])
        if name == "service_logs":
            result = await logs(args.get("service", ""), int(args.get("lines", 60)))
            return result["log"][-10000:]
        if name == "http_get":
            url = args.get("url", "")
            host = httpx.URL(url).host
            if not (host.endswith("aquaflux.internal") or host in {"collections-tools", "tools", "policy"}):
                return "only addresses inside the lab network (aquaflux.internal) can be fetched"
            async with httpx.AsyncClient(follow_redirects=True) as client:
                r = await client.get(url, timeout=15, headers={"Authorization": f"Bearer {GATEWAY_KEY}"} if "models.aquaflux.internal" in url else {})
            return f"HTTP {r.status_code}\n{r.text[:10000]}"
        if name == "last_output":
            runs = load_state().get("runs", {}).get(lab_id or "", {}).get(args.get("block", ""), [])
            if not runs:
                return "that block has not been run yet"
            last = runs[-1]
            return f"exit code {last['code']}, inputs {last.get('inputs')}\n{last['output'][-10000:]}"
    except HTTPException as exc:
        return f"refused: {exc.detail}"
    except Exception as exc:
        return f"tool failed: {type(exc).__name__}: {exc}"
    return "unknown tool"


def step_context(lab_id: str | None, step_id: str | None) -> str:
    if not lab_id:
        return "The participant is on the portal's home page, choosing a lab."
    try:
        lab_doc = read_lab(lab_id)
    except HTTPException:
        return ""
    state = load_state()
    steps = lab_doc.get("steps", [])
    outline = "\n".join(f"  {i + 1}. {s.get('title')} [{s.get('id')}]" + (" (done)" if state.get("done", {}).get(lab_id, {}).get(s.get("id")) else "") for i, s in enumerate(steps))
    text = f"Current lab: {lab_doc.get('title')} ({lab_id}), files in labs/{lab_id}/.\nSummary: {lab_doc.get('summary', '')}\nSteps:\n{outline}\n"
    step = next((s for s in steps if s.get("id") == step_id), None)
    if step:
        text += (
            "\nThe step on their screen, as the portal defines it (YAML; `hint` and `solution` blocks are collapsed for "
            "the participant, so do not recite a solution unless asked):\n" + yaml.safe_dump(step, sort_keys=False, allow_unicode=True)[:9000]
        )
        runs = state.get("runs", {}).get(lab_id, {})
        recent = []
        for block in step.get("blocks", []):
            for run_ in runs.get(block.get("id", ""), [])[-1:]:
                recent.append(f"[{block.get('id')}] exit {run_['code']}:\n{run_['output'][-1500:]}")
        if recent:
            text += "\nMost recent output of this step's blocks:\n" + "\n".join(recent)
        notes = state.get("notes", {}).get(lab_id, {})
        if notes:
            text += "\nTheir notes so far: " + json.dumps(notes)[:1500]
    return text


@app.post("/api/chat")
async def chat(request: Request) -> StreamingResponse:
    body = await request.json()
    lab_id, step_id = body.get("lab"), body.get("step")
    history = [m for m in body.get("messages", []) if m.get("role") in ("user", "assistant")][-16:]
    messages: list[dict] = [{"role": "system", "content": ASSISTANT_RULES + "\n\n" + step_context(lab_id, step_id)}] + history

    async def gen() -> AsyncIterator[bytes]:
        async with httpx.AsyncClient(timeout=httpx.Timeout(120, connect=10)) as client:
            for _round in range(7):
                payload = {"model": ASSISTANT_MODEL, "messages": messages, "stream": True, "temperature": 0.3, "max_tokens": 1500}
                if _round < 6:
                    payload["tools"] = TOOLS
                content, calls = "", {}
                try:
                    async with client.stream("POST", f"{GATEWAY}/v1/chat/completions", headers={"Authorization": f"Bearer {GATEWAY_KEY}"}, json=payload) as r:
                        if r.status_code != 200:
                            text = (await r.aread()).decode("utf-8", "replace")
                            if "429" in text or r.status_code == 429:
                                msg = "The model is busy right now (rate limit). Wait a few seconds and ask again."
                            elif "401" in text or "Access denied" in text:
                                msg = "The hosted model refused the key. Open the key dialog (top right) and paste your key again."
                            else:
                                msg = f"The gateway answered HTTP {r.status_code}: {text[:300]}"
                            yield ndjson("error", message=msg)
                            return
                        async for line in r.aiter_lines():
                            if not line.startswith("data:"):
                                continue
                            data = line[5:].strip()
                            if data == "[DONE]":
                                break
                            try:
                                delta = json.loads(data)["choices"][0]["delta"]
                            except (ValueError, KeyError, IndexError):
                                continue
                            if delta.get("content"):
                                content += delta["content"]
                                yield ndjson("delta", text=delta["content"])
                            for call in delta.get("tool_calls") or []:
                                slot = calls.setdefault(call.get("index", 0), {"id": "", "name": "", "arguments": ""})
                                if call.get("id"):
                                    slot["id"] = call["id"]
                                fn = call.get("function") or {}
                                if fn.get("name"):
                                    slot["name"] = fn["name"]
                                if fn.get("arguments"):
                                    slot["arguments"] += fn["arguments"]
                except Exception as exc:
                    yield ndjson("error", message=f"No answer from the model gateway ({type(exc).__name__}). Check the Status tab.")
                    return
                if not calls:
                    yield ndjson("done")
                    return
                tool_calls = [
                    {"id": c["id"] or f"call_{i}", "type": "function", "function": {"name": c["name"], "arguments": c["arguments"] or "{}"}}
                    for i, c in sorted(calls.items())
                ]
                messages.append({"role": "assistant", "content": content or None, "tool_calls": tool_calls})
                for call in tool_calls:
                    try:
                        args = json.loads(call["function"]["arguments"])
                    except ValueError:
                        args = {}
                    yield ndjson("tool", name=call["function"]["name"], args=args)
                    result = await call_tool(call["function"]["name"], args, lab_id)
                    messages.append({"role": "tool", "tool_call_id": call["id"], "content": result})
            yield ndjson("done")

    return StreamingResponse(gen(), media_type="application/x-ndjson")


# ----------------------------------------------------------------------------- the page

@app.get("/")
def index() -> FileResponse:
    return FileResponse(HERE / "static" / "index.html", headers={"Cache-Control": "no-cache"})


@app.exception_handler(HTTPException)
async def http_error(_: Request, exc: HTTPException) -> JSONResponse:
    return JSONResponse({"error": exc.detail}, status_code=exc.status_code)


app.mount("/static", StaticFiles(directory=HERE / "static"), name="static")
