/* The lab portal's page. No framework: one state object, a few render functions. */
"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue;
    if (k === "class") node.className = v;
    else if (k === "html") node.innerHTML = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null) node.append(c.nodeType ? c : document.createTextNode(c));
  return node;
};

const S = {
  config: {}, labs: [], lab: null, stepIndex: 0, state: {}, status: null,
  chat: JSON.parse(localStorage.getItem("chat") || "[]"), chatBusy: false, editors: {},
};

const api = async (path, opts = {}) => {
  const r = await fetch(path, opts.body ? { method: opts.method || "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(opts.body) } : opts);
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
  return r.json();
};

/* Read a streamed NDJSON response, calling onEvent for each line. */
async function stream(path, body, onEvent) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
  if (!r.ok || !r.body) { onEvent({ type: "error", message: `HTTP ${r.status}` }); return; }
  const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (line.trim()) { try { onEvent(JSON.parse(line)); } catch (_) { /* ignore a broken line */ } }
    }
  }
}

const esc = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
/* Terminal colours to spans: enough for the lab scripts' green ok, red FAIL, bold headings. */
function ansi(text) {
  let open = 0;
  const html = esc(text).replace(/\x1b\[([0-9;]*)m/g, (_, codes) => {
    let out = "";
    for (const code of (codes || "0").split(";")) {
      const cls = { 1: "b", 31: "red", 32: "green", 33: "yellow", 34: "blue", 36: "cyan", 90: "dim", 2: "dim" }[+code];
      if (+code === 0 || code === "") { out += "</span>".repeat(open); open = 0; }
      else if (cls) { out += `<span class="a-${cls}">`; open++; }
    }
    return out;
  });
  return html.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "") + "</span>".repeat(open);
}

/* A tiny Markdown renderer for the assistant's answers. */
function mdLite(src) {
  const blocks = []; let text = src.replace(/```(\w*)\n?([\s\S]*?)(```|$)/g, (_, lang, code) => { blocks.push(`<pre><code>${esc(code.replace(/\n$/, ""))}</code></pre>`); return `\u0000${blocks.length - 1}\u0000`; });
  text = esc(text)
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  const out = []; let list = null;
  for (const line of text.split("\n")) {
    const li = line.match(/^\s*(?:[-*]|\d+\.)\s+(.*)/); const h = line.match(/^(#{1,4})\s+(.*)/);
    if (li) { const kind = /^\s*\d+\./.test(line) ? "ol" : "ul"; if (list !== kind) { if (list) out.push(`</${list}>`); out.push(`<${kind}>`); list = kind; } out.push(`<li>${li[1]}</li>`); continue; }
    if (list) { out.push(`</${list}>`); list = null; }
    if (h) out.push(`<h4>${h[2]}</h4>`); else if (line.trim() === "") out.push("<br>"); else out.push(`<p>${line}</p>`);
  }
  if (list) out.push(`</${list}>`);
  return out.join("").replace(/(<br>)+/g, "<br>").replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[+i]);
}

/* ------------------------------------------------------------------ navigation */

function go(labId, stepId) { location.hash = labId ? `#/${labId}${stepId ? "/" + stepId : ""}` : "#/"; }

async function route() {
  const [, labId, stepId] = location.hash.split("/");
  showTab("guide");
  if (!labId) { S.lab = null; renderSidebar(); renderHome(); renderSuggestions(); return; }
  if (!S.lab || S.lab.id !== labId) {
    try { S.lab = await api(`/api/labs/${labId}`); } catch (e) { S.lab = null; go(); return; }
    S.editors = {};
  }
  const idx = S.lab.steps.findIndex((s) => s.id === stepId);
  S.stepIndex = stepId === "debrief" ? S.lab.steps.length : stepId ? Math.max(idx, 0) : -1;
  renderSidebar(); renderLab(); renderSuggestions();
  $("#main").scrollTop = 0; $("#view-guide").scrollTop = 0;
}

function showTab(name) {
  for (const b of document.querySelectorAll("#tabs button")) b.classList.toggle("active", b.dataset.tab === name);
  for (const v of document.querySelectorAll(".view")) v.classList.toggle("active", v.id === `view-${name}`);
  const host = location.hostname;
  if (name === "editor" && !$("#editor-frame").src) $("#editor-frame").src = `http://${host}:${S.config.editor_port}/?folder=${encodeURIComponent(S.config.repo)}`;
  if (name === "browser" && !$("#browser-frame").src) $("#browser-frame").src = `http://${host}:${S.config.browser_port}/`;
  if (name === "status") renderStatus(true);
}

/* ------------------------------------------------------------------ sidebar and home */

const isDone = (labId, stepId) => !!((S.state.done || {})[labId] || {})[stepId];
const labProgress = (lab) => lab.steps.length ? lab.steps.filter((s) => isDone(lab.id, s.id)).length / lab.steps.length : 0;

function renderSidebar() {
  const side = $("#sidebar"); side.innerHTML = "";
  if (!S.lab) {
    side.append(el("div", { class: "side-title" }, "Today"));
    for (const lab of S.labs.filter((l) => !l.extra)) side.append(sideLab(lab));
    side.append(el("div", { class: "side-title" }, "Free space"));
    for (const lab of S.labs.filter((l) => l.extra)) side.append(sideLab(lab));
    return;
  }
  side.append(el("button", { class: "back", onclick: () => go() }, "← All labs"));
  side.append(el("div", { class: "side-lab-title" }, S.lab.title));
  const list = el("ol", { class: "steps" });
  list.append(el("li", { class: S.stepIndex === -1 ? "current" : "", onclick: () => go(S.lab.id) }, el("span", { class: "num" }, "i"), el("span", {}, "Overview")));
  S.lab.steps.forEach((step, i) => {
    list.append(el("li", { class: (i === S.stepIndex ? "current " : "") + (isDone(S.lab.id, step.id) ? "done" : ""), onclick: () => go(S.lab.id, step.id) },
      el("span", { class: "num" }, isDone(S.lab.id, step.id) ? "✓" : String(i + 1)), el("span", {}, step.title, hasEdit(step) ? el("span", { class: "side-edit", title: "You change a file in this step" }, "✎ you write") : null)));
  });
  if (S.lab.debrief_html) list.append(el("li", { class: S.stepIndex === S.lab.steps.length ? "current" : "", onclick: () => go(S.lab.id, "debrief") }, el("span", { class: "num" }, "★"), el("span", {}, "What you now know")));
  side.append(list);
}

function sideLab(lab) {
  const p = labProgress(lab);
  return el("button", { class: "side-lab", onclick: () => go(lab.id) },
    el("span", { class: "ring", style: `--p:${Math.round(p * 100)}` }), el("span", {}, lab.title));
}

function renderHome() {
  const g = $("#guide"); g.innerHTML = "";
  g.append(el("div", { class: "hero" },
    el("h1", {}, "AI in integration, hands on"),
    el("p", {}, "Everything you need is on this page: the steps, the buttons that run them, your results, an editor with a terminal, and an assistant that runs on the same model gateway you are about to govern. Nothing to install, nothing to read elsewhere.")));
  g.append(stackMap([]));
  const card = (lab, n) => el("button", { class: "lab-card" + (lab.extra ? " extra" : ""), onclick: () => go(lab.id) },
    el("div", { class: "lab-card-top" }, n ? el("span", { class: "lab-n" }, String(n)) : null, el("span", { class: "lab-min" }, lab.minutes ? `${lab.minutes} min` : "")),
    el("h3", {}, lab.title), el("p", {}, lab.summary || ""),
    el("div", { class: "bar" }, el("span", { style: `width:${Math.round(labProgress(lab) * 100)}%` })));
  g.append(el("h2", {}, "Today's three labs"));
  g.append(el("div", { class: "cards3" }, S.labs.filter((l) => !l.extra).map((l, i) => card(l, i + 1))));
  const extras = S.labs.filter((l) => l.extra);
  if (extras.length) {
    g.append(el("h2", {}, "Free space"), el("p", { class: "muted" }, "Finished early, or curious? These run on the same stack, which is already up. Pick any."));
    g.append(el("div", { class: "cards3" }, extras.map((l) => card(l))));
  }
}

/* ------------------------------------------------------------------ the stack map */

const MAP = [
  ["You", [["you", "You, in this portal"], ["agent", "Scripts and agents"]]],
  ["Control layer", [["models", "Model gateway"], ["tools", "Tool gateway"], ["policy", "Policy engine"], ["approvals", "Approvals"], ["identity", "Identity provider"]]],
  ["Behind the gateways", [["hosted-model", "Hosted model"], ["collections-tools", "MCP tool server"], ["mdm", "Meter data"], ["cis", "Customer info"], ["wom", "Work orders"]]],
  ["Evidence and state", [["telemetry", "Traces and audit"], ["workflow", "Workflow engine"], ["db", "Database"], ["vectors", "Vector engine"]]],
];

function stackMap(focus) {
  const byId = {}; for (const c of (S.status ? S.status.components : [])) byId[c.id] = c;
  const map = el("div", { class: "map" + (focus.length ? " focused" : "") });
  for (const [row, nodes] of MAP) {
    map.append(el("div", { class: "map-row" }, el("div", { class: "map-label" }, row),
      el("div", { class: "map-nodes" }, nodes.map(([id, label]) => {
        const c = byId[id]; const state = id === "you" || id === "agent" ? "ok" : !c ? "unknown" : c.ok ? "ok" : "down";
        return el("div", { class: `node ${state}` + (focus.includes(id) ? " focus" : ""), title: c ? c.detail : "", "data-node": id }, el("span", { class: "dot" }), label);
      }))));
  }
  return map;
}

/* ------------------------------------------------------------------ a lab */

function renderLab() {
  const lab = S.lab; const g = $("#guide"); g.innerHTML = "";
  if (S.stepIndex === -1) return renderOverview();
  if (S.stepIndex >= lab.steps.length) {
    g.append(el("div", { class: "crumb" }, lab.title), el("h1", {}, "What you now know"), el("div", { class: "md", html: lab.debrief_html || "" }));
    g.append(el("div", { class: "step-nav" }, el("button", { class: "ghost", onclick: () => go(lab.id, lab.steps[lab.steps.length - 1].id) }, "← Back"), el("button", { class: "primary", onclick: () => go() }, "All labs")));
    return;
  }
  const step = lab.steps[S.stepIndex];
  g.append(el("div", { class: "crumb" }, `${lab.title} · step ${S.stepIndex + 1} of ${lab.steps.length}`));
  g.append(el("h1", {}, step.title));
  if ((step.focus || []).length) g.append(stackMap(step.focus));
  g.append(todoStrip(step));
  for (const block of step.blocks || []) { const node = renderBlock(block); if (node) g.append(node); }
  const done = isDone(lab.id, step.id);
  const next = S.stepIndex + 1 < lab.steps.length ? lab.steps[S.stepIndex + 1].id : (lab.debrief_html ? "debrief" : null);
  g.append(el("div", { class: "step-nav" },
    el("button", { class: "ghost", onclick: () => go(lab.id, S.stepIndex > 0 ? lab.steps[S.stepIndex - 1].id : undefined) }, "← Back"),
    el("label", { class: "done-toggle" }, el("input", { type: "checkbox", checked: done, onchange: (e) => markDone(step.id, e.target.checked) }), "I have done this step"),
    el("button", { class: "primary", onclick: async () => { await markDone(step.id, true); next ? go(lab.id, next) : go(); } }, next ? "Done, next step →" : "Done")));
  for (const ed of Object.values(S.editors)) ed.refresh();
}

function renderOverview() {
  const lab = S.lab; const g = $("#guide");
  g.append(el("div", { class: "crumb" }, lab.extra ? "Free space" : "Today's labs"), el("h1", {}, lab.title));
  g.append(el("p", { class: "lead", html: lab.summary_html || esc(lab.summary || "") }));
  if (lab.story_html) g.append(el("div", { class: "md story", html: lab.story_html }));
  if ((lab.goals || []).length) g.append(el("div", { class: "goals" }, el("h3", {}, "When you are done you can"), el("ul", {}, lab.goals.map((x) => el("li", {}, x)))));
  const prepared = (S.state.prepared || {})[lab.id];
  const box = el("div", { class: "block prepare" },
    el("h3", {}, "Prepare this lab"),
    el("p", {}, "One button puts the data, the policies and the tool catalogue in this lab's starting state and checks that everything it needs answers. Press it again whenever you want to start over."));
  const out = el("pre", { class: "out hidden" });
  const btn = el("button", { class: "primary" }, prepared ? "Prepare again" : "Prepare this lab");
  const start = el("button", { class: "primary" + (prepared ? "" : " hidden"), onclick: () => go(lab.id, lab.steps[0].id) }, "Start →");
  btn.addEventListener("click", async () => {
    btn.disabled = true; out.classList.remove("hidden"); out.innerHTML = ""; let raw = ""; let code = 1;
    await stream(`/api/labs/${lab.id}/prepare`, {}, (ev) => { if (ev.type === "out") { raw += ev.data; out.innerHTML = ansi(raw); out.scrollTop = out.scrollHeight; } else if (ev.type === "exit") code = ev.code; });
    btn.disabled = false; btn.textContent = "Prepare again";
    if (code === 0) { start.classList.remove("hidden"); await refreshState(); } else out.insertAdjacentElement("afterend", explainButton(() => raw, "The preparation of this lab failed. What is wrong and what should I do?"));
  });
  box.append(el("div", { class: "row" }, btn, start, el("span", { class: "muted" }, lab.minutes ? `About ${lab.minutes} minutes` : "")), out);
  g.append(box);
  g.append(el("h3", {}, "Steps"), el("ol", { class: "outline" }, lab.steps.map((s) => el("li", { class: isDone(lab.id, s.id) ? "done" : "", onclick: () => go(lab.id, s.id) }, s.title))));
}

async function markDone(stepId, done) {
  await api("/api/state/done", { body: { lab: S.lab.id, step: stepId, done } });
  await refreshState(); renderSidebar();
}

async function refreshState() { S.state = await api("/api/state"); }

const runsOf = (blockId) => (((S.state.runs || {})[S.lab.id] || {})[blockId] || []);

function explainButton(getText, question) {
  return el("button", { class: "ghost small explain", onclick: () => askAssistant(`${question}\n\n\`\`\`\n${getText().slice(-2500)}\n\`\`\``) }, "Ask the assistant about this");
}

/* Run a block's command and paint its output into `out`. Returns the exit code. */
async function runBlock(block, out, btn, inputs) {
  btn.disabled = true; btn.classList.add("busy"); out.classList.remove("hidden", "fail", "pass"); out.innerHTML = '<span class="a-dim">running…</span>';
  let raw = ""; let code = 1;
  await stream("/api/run", { lab: S.lab.id, block: block.id, inputs }, (ev) => {
    if (ev.type === "out") { raw += ev.data; out.innerHTML = ansi(raw); out.scrollTop = out.scrollHeight; }
    else if (ev.type === "exit") code = ev.code;
    else if (ev.type === "error") raw += ev.message;
  });
  if (!raw.trim()) out.innerHTML = `<span class="a-dim">(no output, exit code ${code})</span>`;
  btn.disabled = false; btn.classList.remove("busy");
  await refreshState();
  return { code, raw };
}

function outputPane(block) {
  const last = runsOf(block.id).slice(-1)[0];
  const out = el("pre", { class: "out" + (last ? "" : " hidden") });
  if (last) out.innerHTML = ansi(last.output) || `<span class="a-dim">(no output, exit code ${last.code})</span>`;
  return out;
}

function renderBlock(block) {
  switch (block.type) {
    case "text": return el("div", { class: "md", html: block.md_html || "" });
    case "run": {
      const out = outputPane(block); const tools = el("div", { class: "out-tools" });
      const btn = el("button", { class: "run" }, "▶ ", block.label || "Run");
      btn.addEventListener("click", async () => { tools.innerHTML = ""; const r = await runBlock(block, out, btn); if (r.code !== 0) tools.append(explainButton(() => r.raw, `This command in step "${S.lab.steps[S.stepIndex].title}" ended with exit code ${r.code}. What does it mean?`)); });
      return el("div", { class: "block run-block" },
        el("div", { class: "row" }, btn, el("details", { class: "cmd" }, el("summary", {}, "what this runs"), el("pre", {}, block.cmd.trim()))),
        block.look_for_html ? el("div", { class: "look", html: `<span class="tag">Look for</span>${block.look_for_html}` }) : null, out, tools);
    }
    case "check": {
      const out = outputPane(block); const verdict = el("div", { class: "verdict hidden" });
      const paint = (ok) => { verdict.className = "verdict " + (ok ? "pass" : "fail"); verdict.innerHTML = (ok ? "✓ " : "✗ ") + ((ok ? block.pass_html : block.fail_html) || (ok ? "Passed." : "Not yet.")); };
      const prior = ((S.state.checks || {})[S.lab.id] || {})[block.id]; if (prior !== undefined) paint(prior);
      const btn = el("button", { class: "check" }, "✓ ", block.label || "Check this step");
      btn.addEventListener("click", async () => { const r = await runBlock(block, out, btn); paint(r.code === 0); if (r.code === 0 && !isDone(S.lab.id, S.lab.steps[S.stepIndex].id)) { /* leave marking done to the participant */ } });
      return el("div", { class: "block check-block" }, el("div", { class: "row" }, btn, el("details", { class: "cmd" }, el("summary", {}, "how this is checked"), el("pre", {}, block.cmd.trim()))), verdict, out);
    }
    case "edit": return editBlock(block);
    case "experiment": return experimentBlock(block);
    case "hint": return el("details", { class: "block hint" }, el("summary", {}, "💡 ", block.title || "Hint"), el("div", { class: "md", html: block.md_html || "" }));
    case "solution": {
      const body = el("div", { class: "md hidden", html: block.md_html || "" });
      const btn = el("button", { class: "ghost small", onclick: () => { body.classList.remove("hidden"); btn.remove(); } }, "Show the solution");
      return el("details", { class: "block solution" }, el("summary", {}, "🔑 ", block.title || "Solution"), el("p", { class: "muted" }, "Try the hints and the assistant first; you learn more from the attempt than from the answer."), btn, body);
    }
    case "note": {
      const saved = (((S.state.notes || {})[S.lab.id] || {})[block.id]) || "";
      const status = el("span", { class: "muted saved" });
      let timer; const ta = el("textarea", { rows: 3, placeholder: "Your answer, in your own words" }); ta.value = saved;
      ta.addEventListener("input", () => { clearTimeout(timer); status.textContent = ""; timer = setTimeout(async () => { await api("/api/state/note", { body: { lab: S.lab.id, id: block.id, text: ta.value } }); status.textContent = "saved"; S.state.notes = S.state.notes || {}; (S.state.notes[S.lab.id] = S.state.notes[S.lab.id] || {})[block.id] = ta.value; }, 600); });
      return el("div", { class: "block note" }, el("div", { class: "q", html: `<span class="tag">Think</span>${block.question_html || ""}` }), ta,
        el("div", { class: "row" }, el("button", { class: "ghost small", onclick: () => askAssistant(`Here is the question: "${block.question}"\nMy answer: "${ta.value || "(nothing yet)"}"\nChallenge my answer: what did I miss?`) }, "Discuss with the assistant"), status));
    }
    case "cards": return el("div", { class: "cards" }, (block.cards || []).map((c) => {
      const card = el("button", { class: "flip", onclick: () => card.classList.toggle("flipped") },
        el("div", { class: "face front" }, el("h4", {}, c.title || ""), el("div", { class: "md", html: c.front_html || "" }), el("span", { class: "turn" }, "turn ↻")),
        el("div", { class: "face back" }, el("h4", {}, c.title || ""), el("div", { class: "md", html: c.back_html || "" })));
      return card;
    }));
    case "open": {
      const target = block.target === "editor" ? "editor" : "browser";
      return el("div", { class: "block open-block" }, block.md_html ? el("div", { class: "md", html: block.md_html }) : null,
        el("button", { class: "run", onclick: async () => { if (target === "editor" && block.file) api("/api/open-in-editor", { body: { path: block.file } }).catch(() => {}); showTab(target); } }, "↗ ", block.label || (target === "editor" ? "Open the editor" : "Open the lab browser")));
    }
    default: return null;
  }
}

const modeFor = (file) => /\.py$/.test(file) ? "python" : /\.(ya?ml)$/.test(file) ? "yaml" : /\.sh$/.test(file) ? "shell" : /\.json$/.test(file) ? { name: "javascript", json: true } : /\.rego$/.test(file) ? "python" : null;

const hasEdit = (step) => (step.blocks || []).some((b) => b.type === "edit");
function todoStrip(step) {
  const n = (t) => (step.blocks || []).filter((b) => b.type === t).length;
  const items = [];
  const jump = (cls) => () => { const t = document.querySelector("#guide ." + cls); if (t) t.scrollIntoView({ behavior: "smooth", block: "center" }); };
  if (n("edit")) items.push(el("button", { class: "todo todo-edit", onclick: jump("edit-block") }, `✎ ${n("edit")} file${n("edit") > 1 ? "s" : ""} to change yourself`));
  if (n("run")) items.push(el("button", { class: "todo", onclick: jump("run-block") }, `▶ ${n("run")} button${n("run") > 1 ? "s" : ""} to press`));
  if (n("experiment")) items.push(el("button", { class: "todo", onclick: jump("experiment") }, `⚗ ${n("experiment")} experiment${n("experiment") > 1 ? "s" : ""}`));
  if (n("check")) items.push(el("button", { class: "todo", onclick: jump("check-block") }, `✓ ${n("check")} check${n("check") > 1 ? "s" : ""}`));
  if (n("note")) items.push(el("span", { class: "todo" }, `✍ ${n("note")} question${n("note") > 1 ? "s" : ""} to answer`));
  if (!items.length) return el("span", {});
  return el("div", { class: "todo-strip" + (n("edit") ? " has-edit" : "") }, el("span", { class: "todo-title" }, "In this step"), items);
}
function editBlock(block) {
  const host = el("div", { class: "editor-host" }); const status = el("span", { class: "muted saved" });
  const out = outputPane(block); const tools = el("div", { class: "out-tools" });
  const cm = CodeMirror(host, { value: "loading…", mode: modeFor(block.file), lineNumbers: true, indentUnit: 4, tabSize: 4, matchBrackets: true, viewportMargin: 40, extraKeys: { Tab: (c) => c.replaceSelection("    "), "Ctrl-S": () => save(), "Cmd-S": () => save() } });
  S.editors[block.id] = cm; let dirty = false; let changed = false;
  const badge = el("span", { class: "turn-state" }, "not changed yet");
  const setChanged = (c) => { changed = !!c; badge.textContent = changed ? "you changed this file" : "not changed yet"; badge.classList.toggle("is-changed", changed); };
  const markTurns = () => { let first = -1; cm.eachLine((h) => { const no = cm.getLineNumber(h); cm.removeLineClass(no, "background", "turn-line"); if (/YOUR TURN \d|YOUR TURN:|\bTODO\b/.test(h.text)) { cm.addLineClass(no, "background", "turn-line"); if (first < 0) first = no; } }); return first; };
  const load = async () => { try { const f = await api(`/api/file?path=${encodeURIComponent(block.file)}`); cm.setValue(f.content); cm.clearHistory(); dirty = false; status.textContent = ""; setChanged(f.changed); let first = markTurns(); if (block.marker) cm.eachLine((h) => { if (h.text.includes(block.marker)) first = cm.getLineNumber(h); }); if (first >= 0) cm.scrollIntoView({ line: first, ch: 0 }, 60); } catch (e) { cm.setValue(`# ${e.message}`); } };
  const save = async () => { const r = await api("/api/file", { method: "PUT", body: { path: block.file, content: cm.getValue() } }); dirty = false; status.textContent = "saved"; setChanged(r.changed); markTurns(); };
  cm.on("change", () => { dirty = true; status.textContent = "not saved"; });
  load();
  const row = el("div", { class: "row" }, el("button", { class: "ghost small", onclick: save }, "Save"));
  if (block.run && block.run.cmd) {
    const btn = el("button", { class: "run" }, "▶ ", block.run.label || "Save and run");
    btn.addEventListener("click", async () => { tools.innerHTML = ""; await save(); if (!changed) tools.append(el("div", { class: "unchanged-note" }, "You have not changed this file yet, so this runs the original. This step asks you to change it: read the instruction above the editor, type your change, then run again.")); const r = await runBlock(block, out, btn); if (r.code !== 0) tools.append(explainButton(() => r.raw, `I edited ${block.file} and running it ended with exit code ${r.code}. Help me find the mistake, with a hint first.`)); });
    row.prepend(btn);
  }
  row.append(el("button", { class: "ghost small", onclick: async () => { if (!confirm(`Put ${block.file} back to the original?`)) return; const f = await api("/api/file/reset", { body: { path: block.file } }); cm.setValue(f.content); status.textContent = "back to the original"; setChanged(false); markTurns(); } }, "Reset to original"),
    el("button", { class: "ghost small", onclick: () => { api("/api/open-in-editor", { body: { path: block.file } }).catch(() => {}); showTab("editor"); } }, "Open in the editor tab"), status);
  return el("div", { class: "block edit-block" },
    el("div", { class: "turn-head" }, el("span", { class: "turn-tag" }, "✎ Your turn"), el("span", { class: "turn-what" }, "Change this file yourself. Type in the editor below, then press ", el("b", {}, block.run && block.run.cmd ? (block.run.label || "Save and run") : "Save"), "."), badge),
    el("div", { class: "file-name" }, block.file), block.intro_html ? el("div", { class: "md", html: block.intro_html }) : null, host, row, out, tools);
}

function experimentBlock(block) {
  const fields = {}; const form = el("div", { class: "inputs" });
  for (const input of block.inputs || []) {
    let field;
    if (input.type === "select") { field = el("select", {}, (input.options || []).map((o) => el("option", { value: o, selected: o === input.default }, o))); }
    else if (input.type === "textarea") { field = el("textarea", { rows: 5, spellcheck: "false" }); field.value = input.default || ""; }
    else { field = el("input", { type: "text", spellcheck: "false" }); field.value = input.default || ""; }
    fields[input.name] = field; form.append(el("label", {}, el("span", {}, input.label || input.name), field));
  }
  const history = el("div", { class: "history" });
  const paintHistory = () => {
    history.innerHTML = "";
    for (const run of runsOf(block.id).slice().reverse()) {
      const label = Object.entries(run.inputs || {}).map(([k, v]) => `${k}=${String(v).length > 60 ? String(v).slice(0, 57) + "…" : v}`).join("  ·  ");
      history.append(el("div", { class: "run-card" }, el("div", { class: "run-head" }, el("span", { class: run.code === 0 ? "ok" : "bad" }, run.code === 0 ? "exit 0" : `exit ${run.code}`), el("span", {}, label || "no inputs"), el("span", { class: "muted" }, new Date(run.ts * 1000).toLocaleTimeString())), el("pre", { class: "out", html: ansi(run.output) })));
    }
  };
  paintHistory();
  const live = el("pre", { class: "out hidden" });
  const btn = el("button", { class: "run" }, "▶ Run the experiment");
  btn.addEventListener("click", async () => { const inputs = {}; for (const [k, f] of Object.entries(fields)) inputs[k] = f.value; await runBlock(block, live, btn, inputs); live.classList.add("hidden"); paintHistory(); });
  return el("div", { class: "block experiment" }, el("h3", {}, "🧪 ", block.title || "Try it yourself"), block.intro_html ? el("div", { class: "md", html: block.intro_html }) : null, form,
    el("div", { class: "row" }, btn, el("details", { class: "cmd" }, el("summary", {}, "what this runs"), el("pre", {}, block.cmd.trim())), el("span", { class: "muted" }, "Your last four runs stay below, to compare.")), live, history);
}

/* ------------------------------------------------------------------ status */

async function pollStatus(force) {
  try { S.status = await api(`/api/status${force ? "?force=1" : ""}`); } catch (_) { S.status = null; }
  const pill = $("#status-pill"); const down = S.status ? S.status.components.filter((c) => !c.ok) : [];
  pill.className = "pill " + (!S.status ? "unknown" : S.status.need_key ? "warn" : down.length ? "bad" : "ok");
  $("#status-text").textContent = !S.status ? "Portal unreachable" : S.status.need_key ? "Key needed" : down.length ? `${down.length} not answering` : "All systems up";
  for (const node of document.querySelectorAll(".map .node[data-node]")) {
    const c = S.status && S.status.components.find((x) => x.id === node.dataset.node);
    if (c) { node.classList.toggle("ok", c.ok); node.classList.toggle("down", !c.ok); node.classList.remove("unknown"); node.title = c.detail; }
  }
  if ($("#view-status").classList.contains("active")) renderStatus(false);
  if (S.status && S.status.need_key && !$("#key-dialog").open && !sessionStorage.getItem("key-asked")) { sessionStorage.setItem("key-asked", "1"); $("#key-dialog").showModal(); }
}

function renderStatus(refresh) {
  const v = $("#status-view"); v.innerHTML = "";
  v.append(el("h1", {}, "Status"), el("p", { class: "muted" }, "Every component of the lab stack, checked from inside the lab network. This replaces every separate check: if a light is red, a lab that needs it will say so too."));
  v.append(el("div", { class: "row" }, el("button", { class: "run", onclick: () => pollStatus(true) }, "↻ Check again"), el("button", { class: "ghost small", onclick: () => askAssistant("Look at the status of my lab stack and tell me whether anything is wrong and how to fix it.") }, "Ask the assistant to diagnose")));
  if (!S.status) { v.append(el("p", {}, "No answer yet.")); if (refresh) pollStatus(false); return; }
  const groups = { control: "Control layer", behind: "Behind the gateways", evidence: "Evidence and state", tools: "Your tools" };
  for (const [gid, title] of Object.entries(groups)) {
    v.append(el("h3", {}, title));
    v.append(el("div", { class: "status-grid" }, S.status.components.filter((c) => c.group === gid).map((c) => {
      const logBox = el("pre", { class: "out hidden" });
      return el("div", { class: "status-card " + (c.ok ? "ok" : "down") }, el("div", { class: "row" }, el("span", { class: "dot" }), el("strong", {}, c.label), el("span", { class: "muted" }, c.detail)),
        ["hosted-model", "editor"].includes(c.id) ? (c.id === "hosted-model" && !c.ok ? el("button", { class: "ghost small", onclick: () => $("#key-dialog").showModal() }, "Enter your key") : null)
          : el("button", { class: "ghost small", onclick: async () => { logBox.classList.toggle("hidden"); if (!logBox.classList.contains("hidden")) { logBox.textContent = "loading…"; const svc = { telemetry: "traces" }[c.id] || c.id; try { logBox.textContent = (await api(`/api/logs/${svc}`)).log || "(empty)"; } catch (e) { logBox.textContent = e.message; } logBox.scrollTop = logBox.scrollHeight; } } }, "Log"), logBox);
    })));
  }
  if (refresh) pollStatus(false);
}

/* ------------------------------------------------------------------ the key */

function setupKeyDialog() {
  const dlg = $("#key-dialog"); const prog = $("#key-progress");
  $("#key-btn").addEventListener("click", () => { prog.innerHTML = ""; dlg.showModal(); });
  $("#key-cancel").addEventListener("click", () => dlg.close());
  $("#key-form").addEventListener("submit", async (e) => {
    e.preventDefault(); const save = $("#key-save"); save.disabled = true; prog.innerHTML = "";
    let ok = false;
    await stream("/api/key", { key: $("#key-input").value }, (ev) => {
      prog.append(el("div", { class: ev.type === "error" ? "bad" : ev.type === "done" ? "ok" : "" }, (ev.type === "error" ? "✗ " : ev.type === "done" ? "✓ " : "… ") + (ev.message || "")));
      if (ev.type === "done") ok = true;
    });
    save.disabled = false;
    if (ok) { $("#key-input").value = ""; await pollStatus(true); setTimeout(() => dlg.close(), 1200); }
  });
}

/* ------------------------------------------------------------------ the assistant */

function saveChat() { localStorage.setItem("chat", JSON.stringify(S.chat.slice(-40))); }

function renderChat() {
  const log = $("#chat-log"); log.innerHTML = "";
  if (!S.chat.length) log.append(el("div", { class: "chat-empty" }, el("p", {}, "I can see which step you are on, your last results, your files and the state of your stack."), el("p", {}, "I give hints first. Ask for the solution when you want it.")));
  for (const m of S.chat) log.append(chatBubble(m));
  log.scrollTop = log.scrollHeight;
}

function chatBubble(m) {
  const node = el("div", { class: `msg ${m.role}` });
  if (m.tools && m.tools.length) node.append(el("div", { class: "tools-used" }, m.tools.map((t) => el("span", {}, t))));
  node.append(el("div", { class: "body", html: m.role === "assistant" ? mdLite(m.content || "") : esc(m.content || "").replace(/\n/g, "<br>") }));
  return node;
}

function renderSuggestions() {
  const box = $("#chat-suggest"); box.innerHTML = "";
  const ideas = !S.lab ? ["Which lab should I start with, and why?", "Is my setup healthy?"]
    : S.stepIndex < 0 ? ["What will I learn in this lab?", "How does this relate to API management?"]
    : ["Give me a hint for this step", "Explain what this step shows", "Suggest an experiment to try here"];
  for (const idea of ideas) box.append(el("button", { class: "chip", onclick: () => askAssistant(idea) }, idea));
}

const TOOL_LABEL = { read_file: (a) => `read ${a.path || "a file"}`, list_dir: (a) => `listed ${a.path || "a folder"}`, stack_status: () => "checked the stack", service_logs: (a) => `read the ${a.service || ""} log`, http_get: (a) => `fetched ${String(a.url || "").replace(/^https?:\/\//, "").slice(0, 40)}`, last_output: (a) => `read your last output (${a.block || ""})` };

async function askAssistant(text) {
  if (S.chatBusy || !text.trim()) return;
  document.body.classList.remove("chat-hidden");
  S.chat.push({ role: "user", content: text.trim() });
  const answer = { role: "assistant", content: "", tools: [] }; S.chat.push(answer);
  renderChat(); S.chatBusy = true; $("#chat-send").disabled = true;
  const log = $("#chat-log"); const bubble = log.lastElementChild; bubble.classList.add("thinking");
  const step = S.lab && S.stepIndex >= 0 && S.stepIndex < S.lab.steps.length ? S.lab.steps[S.stepIndex].id : null;
  const paint = () => { const fresh = chatBubble(answer); fresh.classList.toggle("thinking", !answer.content); bubble.innerHTML = fresh.innerHTML; log.scrollTop = log.scrollHeight; };
  try {
    await stream("/api/chat", { lab: S.lab ? S.lab.id : null, step, messages: S.chat.slice(0, -1).map((m) => ({ role: m.role, content: m.content })) }, (ev) => {
      if (ev.type === "delta") answer.content += ev.text;
      else if (ev.type === "tool") answer.tools.push((TOOL_LABEL[ev.name] || (() => ev.name))(ev.args || {}));
      else if (ev.type === "error") answer.content += (answer.content ? "\n\n" : "") + "⚠ " + ev.message;
      paint();
    });
  } catch (e) { answer.content += `⚠ ${e.message}`; }
  if (!answer.content) answer.content = "(no answer)";
  bubble.classList.remove("thinking"); paint();
  S.chatBusy = false; $("#chat-send").disabled = false; saveChat();
}

/* ------------------------------------------------------------------ start */

async function main() {
  S.config = await api("/api/config");
  [S.labs, S.state] = await Promise.all([api("/api/labs"), api("/api/state")]);
  const host = location.hostname;
  $("#editor-link").href = `http://${host}:${S.config.editor_port}/?folder=${encodeURIComponent(S.config.repo)}`;
  $("#browser-link").href = `http://${host}:${S.config.browser_port}/`;
  for (const b of document.querySelectorAll("#tabs button")) b.addEventListener("click", () => showTab(b.dataset.tab));
  $("#home-btn").addEventListener("click", () => { go(); showTab("guide"); });
  $("#status-pill").addEventListener("click", () => showTab("status"));
  $("#chat-toggle").addEventListener("click", () => document.body.classList.toggle("chat-hidden"));
  $("#chat-clear").addEventListener("click", () => { S.chat = []; saveChat(); renderChat(); });
  $("#chat-form").addEventListener("submit", (e) => { e.preventDefault(); const t = $("#chat-input"); const v = t.value; t.value = ""; askAssistant(v); });
  $("#chat-input").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("#chat-form").requestSubmit(); } });
  setupKeyDialog(); renderChat();
  window.addEventListener("hashchange", route);
  await pollStatus(false); await route();
  setInterval(() => pollStatus(false), 20000);
}

main().catch((e) => { document.body.innerHTML = `<pre style="padding:2rem">The portal could not start: ${e.message}\nRun the start script again and reload.</pre>`; });
