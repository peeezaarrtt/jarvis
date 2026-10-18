/**
 * JARVIS Command Center — one screen over what JARVIS actually knows.
 *
 * Every panel is backed by a real endpoint (/api/command-center, /api/sessions,
 * /api/runs, /api/memory, /api/usage/limits); nothing is invented. DOM is
 * built with createElement / textContent only — run prompts and session
 * transcripts are arbitrary text, so there is no innerHTML here.
 */
import { el } from "../dashboard/ui";

// ── Types (only the fields this page reads) ─────────────────────────────────
interface Connection { name: string; status: "connected" | "failed" | "starting" | "declared"; tools: number }
interface CC {
  brain: { ready: boolean; failed: boolean; model: string | null; generation: number; context_tokens: number; own_tools: number };
  voice: { clients: number; engine: string; voice: string };
  connections: Connection[];
  system: { cpu: number | null; ram: number | null; disk: number | null; cores: number };
  weather: { location: string; temp: number; unit: string; summary: string } | null;
  user_name: string;
  projects_root: string;
  uptime_seconds: number;
}
interface Session {
  session_id: string; roster_name: string | null; voice_name: string | null; project: string;
  state: string; summary: string | null; since: number; needs: string | null;
}
interface Run {
  id: string; project_name: string; prompt: string; summary: string; status: string;
  created_at: number; started_at: number | null; ended_at: number | null; cost_usd: number;
}
interface Limit { key: string; label: string; utilization: number | null; resets_at: number | null }
interface Memory { memories: unknown[]; projects: unknown[]; journal: { slug: string; when: number; reason: string }[] }

const $ = (id: string) => document.getElementById(id)!;

async function get<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(path, { cache: "no-store" });
    return r.ok ? ((await r.json()) as T) : null;
  } catch {
    return null;
  }
}

function replace(node: HTMLElement, children: Node[]): void {
  node.replaceChildren(...children);
}

function hhmm(ts: number): string {
  return new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function ago(ts: number): string {
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function duration(sec: number): string {
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  const h = Math.floor(sec / 3600);
  return `${h}h ${Math.round((sec % 3600) / 60)}m`;
}

/** A run's prompt is wrapped in JARVIS's unattended preamble; show the task. */
function runTitle(r: Run): string {
  if (r.summary) return r.summary;
  const marker = "in the user's own words:";
  const i = r.prompt.indexOf(marker);
  const text = (i >= 0 ? r.prompt.slice(i + marker.length) : r.prompt).trim();
  return text.split("\n")[0] || r.project_name;
}

function waveBars(node: HTMLElement, n: number, max = 24): void {
  const bars: Node[] = [];
  for (let i = 0; i < n; i++) {
    const b = el("i");
    b.style.setProperty("--h", `${6 + Math.random() * (max - 6)}px`);
    b.style.animationDelay = `${(-Math.random() * 1.2).toFixed(2)}s`;
    bars.push(b);
  }
  replace(node, bars);
}

// ── Clock ───────────────────────────────────────────────────────────────────
function tickClock(): void {
  const now = new Date();
  $("clock-date").textContent = now.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  $("clock-time").textContent = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

// ── Renderers ───────────────────────────────────────────────────────────────
function coreItem(ico: string, name: string, sub: string, tone: "" | "warn" | "bad" | "idle" = ""): HTMLElement {
  const li = el("li", "core-item");
  li.append(el("span", "core-ico", ico));
  const body = el("div");
  body.append(el("div", "core-name", name), el("div", `core-sub ${tone}`, sub));
  li.append(body);
  return li;
}

function renderCore(cc: CC | null, sessions: Session[], runs: Run[], mem: Memory | null): void {
  const list = $("core-list");
  if (!cc) {
    replace(list, [coreItem("!", "AI Core", "Unreachable — is the backend running?", "bad")]);
    return;
  }
  const running = runs.filter((r) => r.status === "running" || r.status === "queued").length;
  const working = sessions.filter((s) => s.state === "working").length;
  const conn = cc.connections.filter((c) => c.status === "connected").length;
  const failed = cc.connections.filter((c) => c.status === "failed").length;
  const memCount = mem ? mem.memories.length + mem.projects.length : 0;
  replace(list, [
    coreItem("◉", "AI Core", cc.brain.ready ? "Active" : cc.brain.failed ? "Failed — check the log" : "Starting…",
      cc.brain.ready ? "" : cc.brain.failed ? "bad" : "warn"),
    coreItem("◈", "Memory", `${memCount} stored · ${mem?.journal.length ?? 0} journal`, memCount ? "" : "idle"),
    coreItem("♪", "Voice", cc.voice.clients ? `Online · ${cc.voice.voice}` : `No page open · ${cc.voice.voice}`, cc.voice.clients ? "" : "idle"),
    coreItem("⌘", "Agents", `${working + running} running · ${sessions.length} sessions`, working + running ? "" : "idle"),
    coreItem("⛓", "Connections", `${conn} connected${failed ? ` · ${failed} failed` : ""}`, failed ? "warn" : ""),
    coreItem("⚙", "System", (cc.system.ram ?? 0) > 90 || (cc.system.disk ?? 0) > 95 ? "Under pressure" : "Optimal",
      (cc.system.ram ?? 0) > 90 || (cc.system.disk ?? 0) > 95 ? "warn" : ""),
  ]);
}

type Tone = "info" | "ok" | "warn" | "bad";
interface FeedEntry { ts: number; ico: string; text: string; meta: string; tone: Tone; tag: string }

function renderFeed(cc: CC | null, sessions: Session[], runs: Run[], limits: Limit[], mem: Memory | null): void {
  const now = Date.now() / 1000;
  const items: FeedEntry[] = [];
  for (const s of sessions) {
    if (s.state === "needs_you") {
      items.push({ ts: s.since || now, ico: "!", text: `${s.roster_name || s.voice_name || s.project} needs you`,
        meta: s.needs || s.summary || "Waiting on an answer", tone: "bad", tag: "ACTION" });
    }
  }
  for (const r of runs.slice(0, 12)) {
    const t = r.ended_at ?? r.started_at ?? r.created_at;
    if (r.status === "running" || r.status === "queued") {
      items.push({ ts: t, ico: "▶", text: runTitle(r), meta: `${r.project_name} · ${r.status}`, tone: "info", tag: "RUN" });
    } else if (r.status === "succeeded") {
      items.push({ ts: t, ico: "✓", text: runTitle(r), meta: `${r.project_name} · finished ${ago(t)}`, tone: "ok", tag: "DONE" });
    } else {
      items.push({ ts: t, ico: "✕", text: runTitle(r), meta: `${r.project_name} · ${r.status.replace("_", " ")} ${ago(t)}`, tone: "bad", tag: "FAIL" });
    }
  }
  for (const c of cc?.connections ?? []) {
    if (c.status === "failed") {
      items.push({ ts: now - 1, ico: "⛓", text: `${c.name} would not start`, meta: "Check its entry in connections.json", tone: "warn", tag: "WARN" });
    }
  }
  for (const l of limits) {
    if ((l.utilization ?? 0) >= 75) {
      items.push({ ts: now - 2, ico: "◔", text: `${l.label} at ${Math.round(l.utilization!)}%`,
        meta: l.resets_at ? `Resets ${hhmm(l.resets_at)}` : "Claude subscription limit", tone: (l.utilization ?? 0) >= 90 ? "bad" : "warn", tag: "LIMIT" });
    }
  }
  if (cc?.system.cpu != null) {
    items.push({ ts: now - 3, ico: "⚙", text: `CPU usage at ${Math.round(cc.system.cpu)}%`,
      meta: cc.system.cpu > 80 ? "System under load" : "System load nominal", tone: cc.system.cpu > 80 ? "warn" : "info", tag: "LIVE" });
  }
  const j = mem?.journal[0];
  if (j) items.push({ ts: j.when, ico: "✎", text: "Journal entry written", meta: `${j.reason.replace(/-/g, " ")} · ${ago(j.when)}`, tone: "info", tag: "INFO" });

  items.sort((a, b) => b.ts - a.ts);
  const urgent = items.filter((i) => i.tone === "bad" && i.tag === "ACTION");
  const rest = items.filter((i) => !urgent.includes(i));
  const nodes = [...urgent, ...rest].slice(0, 8).map((i) => {
    const li = el("li", `feed-item ${i.tone}`);
    const body = el("div", "feed-body");
    body.append(el("div", "feed-text", i.text), el("div", "feed-meta", i.meta));
    li.append(el("span", "feed-ico", i.ico), body, el("span", `tag ${i.tone}`, i.tag));
    return li;
  });
  replace($("feed"), nodes.length ? nodes : [el("li", "empty", "All quiet, sir.")]);
}

function renderAgents(sessions: Session[], runs: Run[]): void {
  const cards: Node[] = [];
  const tones = ["c1", "c2", "c3", "c4"];
  const icons = ["</>", "⌕", "◈", "◎"];
  const live = sessions.filter((s) => s.state !== "gone");
  live.forEach((s, i) => {
    const card = el("div", "agent");
    card.title = s.summary || "";
    card.append(el("span", `agent-ico ${tones[i % 4]}`, icons[i % 4]));
    const body = el("div", "agent-body");
    const state = el("div", `agent-state ${s.state}`, s.state.replace("_", " "));
    body.append(el("div", "agent-name", s.roster_name || s.voice_name || s.project), state);
    if (s.state === "working") {
      const w = el("div", `agent-wave`);
      w.style.color = "var(--ok)";
      waveBars(w, 18, 16);
      body.append(w);
    }
    card.append(body);
    cards.push(card);
  });
  for (const r of runs.filter((r) => r.status === "running" || r.status === "queued")) {
    const card = el("div", "agent");
    card.title = runTitle(r);
    card.append(el("span", "agent-ico c2", "▶"));
    const body = el("div", "agent-body");
    body.append(el("div", "agent-name", runTitle(r)), el("div", "agent-state running", `run · ${r.project_name}`));
    card.append(body);
    cards.push(card);
  }
  replace($("agents"), cards.length ? cards : [el("div", "empty", "No Claude Code sessions or runs active.")]);
  const badge = $("nav-sessions");
  badge.hidden = live.length === 0;
  badge.textContent = String(live.length);
}

function renderTimeline(runs: Run[]): void {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const today = runs.filter((r) => r.created_at * 1000 >= start.getTime()).sort((a, b) => a.created_at - b.created_at);
  const nodes = today.map((r) => {
    const li = el("li", "tl-item");
    let status = r.status.replace("_", " ");
    if (r.status === "running") status = `running ${duration(Date.now() / 1000 - (r.started_at ?? r.created_at))}`;
    else if (r.ended_at && r.started_at) status = `${status} · ${duration(r.ended_at - r.started_at)}`;
    li.title = runTitle(r);
    li.append(el("span", "tl-time", hhmm(r.created_at)), el("span", `tl-dot ${r.status}`),
      el("span", "tl-text", runTitle(r)), el("span", "tl-status", status));
    return li;
  });
  replace($("timeline"), nodes.length ? nodes : [el("li", "empty", "No runs yet today.")]);
  const active = runs.filter((r) => r.status === "running" || r.status === "queued").length;
  const badge = $("nav-runs");
  badge.hidden = active === 0;
  badge.textContent = String(active);
}

function setRing(id: string, value: number | null): void {
  const ring = $(id);
  const fg = ring.querySelector<SVGCircleElement>(".ring-fg")!;
  const label = ring.querySelector("b")!;
  const v = value ?? 0;
  fg.style.strokeDashoffset = String(264 * (1 - Math.min(100, v) / 100));
  label.textContent = value == null ? "—" : `${Math.round(v)}%`;
  ring.classList.toggle("warn", v >= 75 && v < 90);
  ring.classList.toggle("bad", v >= 90);
}

function renderMemory(cc: CC | null, mem: Memory | null, limits: Limit[]): void {
  const stats: [string, string][] = [
    ["Memories", String((mem?.memories.length ?? 0) + (mem?.projects.length ?? 0))],
    ["Journal", String(mem?.journal.length ?? 0)],
    ["Context", cc ? `${Math.round(cc.brain.context_tokens / 1000)}k` : "—"],
    ["Tools", cc ? String(cc.brain.own_tools + cc.connections.reduce((n, c) => n + c.tools, 0)) : "—"],
  ];
  const dl = $("mem-stats");
  const nodes: Node[] = [];
  for (const [k, v] of stats) nodes.push(el("dt", "", k), el("dd", "", v));
  replace(dl, nodes);

  const rows = limits.map((l) => {
    const row = el("div", "limit-row");
    const u = l.utilization;
    const bar = el("div", `bar ${(u ?? 0) >= 90 ? "bad" : (u ?? 0) >= 75 ? "warn" : ""}`);
    const fill = el("i");
    fill.style.width = `${Math.min(100, u ?? 0)}%`;
    bar.append(fill);
    row.title = l.resets_at ? `Resets ${new Date(l.resets_at * 1000).toLocaleString()}` : "";
    row.append(el("span", "dim", l.label), bar, el("span", "", u == null ? "—" : `${Math.round(u)}%`));
    return row;
  });
  replace($("limits"), rows);
}

function renderConnections(cc: CC | null): void {
  if (!cc) return;
  const all: Connection[] = [{ name: "jarvis", status: cc.brain.ready ? "connected" : "starting", tools: cc.brain.own_tools }, ...cc.connections];
  replace($("connections"), all.map((c) => {
    const node = el("div", "conn");
    node.append(el("span", "conn-ico", c.name.slice(0, 1)));
    const body = el("div");
    const label = c.status === "connected" ? `Connected · ${c.tools} tools` : c.status === "failed" ? "Failed to start" : c.status === "starting" ? "Starting…" : "Declared";
    body.append(el("div", "conn-name", c.name === "jarvis" ? "Thandiwe (core)" : c.name), el("div", `conn-state ${c.status}`, label));
    node.append(body);
    return node;
  }));
  const n = cc.connections.filter((c) => c.status === "connected").length;
  $("conn-count").textContent = `${n} of ${cc.connections.length} connected`;
}

function renderChrome(cc: CC | null): void {
  const pill = $("sys-pill");
  const text = $("sys-pill-text");
  pill.classList.remove("warn", "bad");
  if (!cc) {
    pill.classList.add("bad");
    text.textContent = "Offline";
    $("f-link").textContent = "Disconnected";
  } else {
    const degraded = !cc.brain.ready || cc.connections.some((c) => c.status === "failed");
    if (!cc.brain.ready) pill.classList.add(cc.brain.failed ? "bad" : "warn");
    else if (degraded) pill.classList.add("warn");
    text.textContent = !cc.brain.ready ? (cc.brain.failed ? "Brain down" : "Starting") : degraded ? "Degraded" : "Optimal";
    $("f-link").textContent = "Linked";
    $("hero-model").textContent = cc.brain.model ? `${cc.brain.model} · gen ${cc.brain.generation}` : "";
    const name = cc.user_name && cc.user_name !== "sir" ? cc.user_name : "Operator";
    $("operator-name").textContent = name;
    $("f-uptime").textContent = duration(cc.uptime_seconds);
    if (cc.weather) {
      $("f-loc").textContent = cc.weather.location;
      $("f-weather").textContent = `${Math.round(cc.weather.temp)}${cc.weather.unit} ${cc.weather.summary}`;
    }
    const listening = cc.voice.clients > 0;
    $("voice-state").textContent = listening ? "Listening…" : "Voice page closed";
    $("side-wave").classList.toggle("quiet", !listening);
    $("talk-sub").textContent = listening ? "I am listening…" : "Open the voice core";
    $("voice-engine").textContent = `Voice: ${cc.voice.voice}${cc.voice.engine === "say" ? " (macOS)" : ""}`;
    taskPathDefault = cc.projects_root;
  }
  setRing("ring-cpu", cc?.system.cpu ?? null);
  setRing("ring-ram", cc?.system.ram ?? null);
  setRing("ring-disk", cc?.system.disk ?? null);
}

// ── Refresh loops ───────────────────────────────────────────────────────────
let slow: { mem: Memory | null; limits: Limit[] } = { mem: null, limits: [] };

async function refreshSlow(): Promise<void> {
  const [mem, lim] = await Promise.all([
    get<Memory>("/api/memory"),
    get<{ windows?: Limit[] }>("/api/usage/limits"),
  ]);
  slow = { mem, limits: lim?.windows ?? [] };
  drawConstellation(Math.max(8, Math.min(26, (mem?.memories.length ?? 0) + (mem?.journal.length ?? 0))));
}

async function refresh(): Promise<void> {
  const [cc, ses, runRes] = await Promise.all([
    get<CC>("/api/command-center"),
    get<{ sessions: Session[] }>("/api/sessions"),
    get<{ runs: Run[] }>("/api/runs?limit=40"),
  ]);
  const sessions = ses?.sessions ?? [];
  const runs = runRes?.runs ?? [];
  renderChrome(cc);
  renderCore(cc, sessions, runs, slow.mem);
  renderFeed(cc, sessions, runs, slow.limits, slow.mem);
  renderAgents(sessions, runs);
  renderTimeline(runs);
  renderMemory(cc, slow.mem, slow.limits);
  renderConnections(cc);
}

// ── New task dialog ─────────────────────────────────────────────────────────
let taskPathDefault = "";

function setupTaskDialog(): void {
  const dialog = $("task-dialog") as HTMLDialogElement;
  const prompt = $("task-prompt") as HTMLTextAreaElement;
  const path = $("task-path") as HTMLInputElement;
  const err = $("task-error");
  const go = $("task-go") as HTMLButtonElement;
  $("q-task").addEventListener("click", () => {
    err.hidden = true;
    if (!path.value) path.value = taskPathDefault;
    dialog.showModal();
    prompt.focus();
  });
  $("task-cancel").addEventListener("click", () => dialog.close());
  $("task-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    go.disabled = true;
    err.hidden = true;
    try {
      const r = await fetch("/api/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: prompt.value.trim(), project_path: path.value.trim() }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
      prompt.value = "";
      dialog.close();
      void refresh();
    } catch (ex) {
      err.textContent = `Could not start the run: ${(ex as Error).message}`;
      err.hidden = false;
    } finally {
      go.disabled = false;
    }
  });
}

// ── Canvas: the globe ───────────────────────────────────────────────────────
function startGlobe(): void {
  const canvas = $("globe") as HTMLCanvasElement;
  const ctx = canvas.getContext("2d")!;
  const N = 420;
  const pts: [number, number, number][] = [];
  for (let i = 0; i < N; i++) { // fibonacci sphere
    const y = 1 - (i / (N - 1)) * 2;
    const r = Math.sqrt(1 - y * y);
    const th = i * 2.399963;
    pts.push([Math.cos(th) * r, y, Math.sin(th) * r]);
  }
  const links: [number, number][] = [];
  for (let i = 0; i < N; i++) {
    for (let j = i + 1; j < N; j++) {
      const d = (pts[i][0] - pts[j][0]) ** 2 + (pts[i][1] - pts[j][1]) ** 2 + (pts[i][2] - pts[j][2]) ** 2;
      if (d < 0.028 && Math.random() < 0.55) links.push([i, j]);
    }
  }
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let rot = 0;
  function frame(): void {
    const dpr = devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) { canvas.width = w * dpr; canvas.height = h * dpr; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const R = Math.min(w, h) * 0.38, cx = w / 2, cy = h / 2;
    const glow = ctx.createRadialGradient(cx, cy, R * 0.2, cx, cy, R * 1.5);
    glow.addColorStop(0, "rgba(63,210,255,0.16)");
    glow.addColorStop(1, "rgba(63,210,255,0)");
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);
    const cos = Math.cos(rot), sin = Math.sin(rot), tilt = 0.35, ct = Math.cos(tilt), st = Math.sin(tilt);
    const proj = pts.map(([x, y, z]) => {
      const x1 = x * cos + z * sin, z1 = -x * sin + z * cos;
      const y2 = y * ct - z1 * st, z2 = y * st + z1 * ct;
      return [cx + x1 * R, cy + y2 * R, z2] as const;
    });
    ctx.lineWidth = 0.6;
    for (const [a, b] of links) {
      const za = (proj[a][2] + proj[b][2]) / 2;
      ctx.strokeStyle = `rgba(76,168,232,${0.06 + (za + 1) * 0.16})`;
      ctx.beginPath(); ctx.moveTo(proj[a][0], proj[a][1]); ctx.lineTo(proj[b][0], proj[b][1]); ctx.stroke();
    }
    for (const [x, y, z] of proj) {
      ctx.fillStyle = `rgba(150,225,255,${0.2 + (z + 1) * 0.38})`;
      const s = 0.8 + (z + 1) * 0.7;
      ctx.fillRect(x - s / 2, y - s / 2, s, s);
    }
    // orbital rings
    ctx.strokeStyle = "rgba(63,210,255,0.35)";
    ctx.lineWidth = 1;
    for (const [rx, ry, a] of [[1.45, 0.32, -0.25], [1.25, 0.2, 0.3]] as const) {
      ctx.beginPath(); ctx.ellipse(cx, cy, R * rx, R * ry, a, 0, Math.PI * 2); ctx.stroke();
      const t = rot * 2.2 + rx;
      const ox = Math.cos(t) * R * rx, oy = Math.sin(t) * R * ry;
      ctx.fillStyle = "#bff2ff";
      ctx.beginPath();
      ctx.arc(cx + ox * Math.cos(a) - oy * Math.sin(a), cy + ox * Math.sin(a) + oy * Math.cos(a), 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
    // base rings
    for (let i = 0; i < 3; i++) {
      ctx.strokeStyle = `rgba(63,210,255,${0.25 - i * 0.07})`;
      ctx.beginPath(); ctx.ellipse(cx, cy + R * 1.05, R * (0.7 + i * 0.25), R * (0.1 + i * 0.035), 0, 0, Math.PI * 2); ctx.stroke();
    }
    if (!reduce) rot += 0.0025;
    if (!document.hidden) requestAnimationFrame(frame);
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) requestAnimationFrame(frame); });
  requestAnimationFrame(frame);
}

// ── Canvas: memory constellation ────────────────────────────────────────────
function drawConstellation(n: number): void {
  const canvas = $("constellation") as HTMLCanvasElement;
  const ctx = canvas.getContext("2d")!;
  const dpr = devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  canvas.width = w * dpr; canvas.height = h * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const pts = Array.from({ length: n }, (_, i) => [8 + (i / (n - 1)) * (w - 16), h / 2 + (rnd() - 0.5) * h * 0.75] as const);
  ctx.strokeStyle = "rgba(63,210,255,0.45)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.stroke();
  for (let i = 0; i + 3 < n; i += 3) {
    ctx.beginPath(); ctx.moveTo(pts[i][0], pts[i][1]); ctx.lineTo(pts[i + 3][0], pts[i + 3][1]); ctx.stroke();
  }
  for (const [x, y] of pts) {
    ctx.fillStyle = "#bff2ff";
    ctx.shadowColor = "#3fd2ff"; ctx.shadowBlur = 6;
    ctx.beginPath(); ctx.arc(x, y, 2, 0, Math.PI * 2); ctx.fill();
  }
  ctx.shadowBlur = 0;
}

// ── Boot ────────────────────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", () => {
  tickClock();
  setInterval(tickClock, 1000);
  waveBars($("side-wave"), 34);
  document.querySelectorAll<HTMLElement>(".talk-wave").forEach((n) => waveBars(n, 14, 20));
  setupTaskDialog();
  startGlobe();
  void refreshSlow().then(refresh);
  setInterval(() => void refresh(), 4000);
  setInterval(() => void refreshSlow(), 30000);
});
