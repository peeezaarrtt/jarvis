/**
 * The voice page's HUD: the same readings the Command Center shows, from the
 * same endpoints (/api/command-center, /api/sessions, /api/runs/stats), in the
 * same widgets (status pill, clock, AI core list, rings, footer chips).
 *
 * Only counts and JARVIS's own readings are shown here — never another
 * session's text — and everything goes through textContent.
 */

interface Connection { name: string; status: string; tools: number }
interface CC {
  brain: { ready: boolean; failed: boolean; model: string | null; generation: number; context_tokens: number; own_tools: number };
  voice: { clients: number; engine: string; voice: string };
  connections: Connection[];
  system: { cpu: number | null; ram: number | null; disk: number | null } | null;
  weather: { location: string; temp: number; unit: string; summary: string } | null;
  user_name: string;
  uptime_seconds: number;
}
interface Session { state: string }
interface RunStats { by_status: Record<string, number>; total_runs: number }

const $ = (id: string) => document.getElementById(id);

function setText(id: string, text: string) {
  const n = $(id);
  if (n) n.textContent = text;
}

async function getJSON<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(path, { cache: "no-store" });
    return r.ok ? ((await r.json()) as T) : null;
  } catch {
    return null;
  }
}

function duration(sec: number): string {
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  const h = Math.floor(sec / 3600);
  return `${h}h ${Math.round((sec % 3600) / 60)}m`;
}

function tokens(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

function tickClock() {
  const now = new Date();
  setText("clock-date", now.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long", year: "numeric" }));
  setText("clock-time", now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }));
}

function waveBars(node: Element, n: number, max: number) {
  const bars: Node[] = [];
  for (let i = 0; i < n; i++) {
    const b = document.createElement("i");
    b.style.setProperty("--h", `${6 + Math.random() * (max - 6)}px`);
    b.style.animationDelay = `${(-Math.random() * 1.2).toFixed(2)}s`;
    bars.push(b);
  }
  node.replaceChildren(...bars);
}

function setRing(id: string, value: number | null | undefined) {
  const ring = $(id);
  if (!ring) return;
  const fg = ring.querySelector<SVGCircleElement>(".ring-fg");
  const label = ring.querySelector("b");
  const v = value ?? 0;
  if (fg) fg.style.strokeDashoffset = String(264 * (1 - Math.min(100, v) / 100));
  if (label) label.textContent = value == null ? "—" : `${Math.round(v)}%`;
  ring.classList.toggle("warn", v >= 75 && v < 90);
  ring.classList.toggle("bad", v >= 90);
}

function coreItem(ico: string, name: string, sub: string, tone: "" | "warn" | "bad" | "idle" = ""): HTMLElement {
  const li = document.createElement("li");
  li.className = "core-item";
  const i = document.createElement("span");
  i.className = "core-ico";
  i.textContent = ico;
  const body = document.createElement("div");
  const n = document.createElement("div");
  n.className = "core-name";
  n.textContent = name;
  const s = document.createElement("div");
  s.className = `core-sub ${tone}`;
  s.textContent = sub;
  body.append(n, s);
  li.append(i, body);
  return li;
}

function setPill(tone: "" | "warn" | "bad", text: string) {
  const pill = $("sys-pill");
  if (!pill) return;
  pill.classList.remove("warn", "bad");
  if (tone) pill.classList.add(tone);
  setText("sys-pill-text", text);
}

function renderCC(cc: CC | null) {
  const list = $("core-list");
  if (!cc) {
    setPill("bad", "Offline");
    list?.replaceChildren(coreItem("◉", "AI Core", "Can't reach the server", "bad"));
    return;
  }
  const failed = cc.connections.filter((c) => c.status === "failed");
  const connected = cc.connections.filter((c) => c.status === "connected");
  if (!cc.brain.ready) setPill(cc.brain.failed ? "bad" : "warn", cc.brain.failed ? "Brain down" : "Starting");
  else setPill(failed.length ? "warn" : "", failed.length ? "Degraded" : "Optimal");

  const name = cc.user_name && cc.user_name !== "sir" ? cc.user_name : "Operator";
  setText("operator-name", name);

  list?.replaceChildren(
    coreItem("◉", "Brain",
      cc.brain.ready ? `${cc.brain.model ?? "ready"} · gen ${cc.brain.generation}` : cc.brain.failed ? "Down" : "Starting…",
      cc.brain.ready ? "" : cc.brain.failed ? "bad" : "warn"),
    coreItem("◧", "Context", `${tokens(cc.brain.context_tokens)} tokens · ${cc.brain.own_tools} tools`, "idle"),
    coreItem("♪", "Voice", `${cc.voice.voice}${cc.voice.engine === "say" ? " (macOS)" : ""}`),
    coreItem("⛓", "Connections",
      cc.connections.length ? `${connected.length} connected${failed.length ? ` · ${failed.length} failed` : ""}` : "None declared",
      failed.length ? "warn" : cc.connections.length ? "" : "idle"),
  );

  setRing("ring-cpu", cc.system?.cpu);
  setRing("ring-ram", cc.system?.ram);
  setRing("ring-disk", cc.system?.disk);

  if (cc.weather) {
    setText("f-loc", cc.weather.location);
    setText("f-weather", `${Math.round(cc.weather.temp)}${cc.weather.unit} ${cc.weather.summary}`);
  }
  setText("f-uptime", duration(cc.uptime_seconds));
  setText("voice-engine", `Voice: ${cc.voice.voice}${cc.voice.engine === "say" ? " (macOS)" : ""}`);
}

function renderSessions(data: { sessions: Session[] } | null) {
  if (!data) return;
  const live = data.sessions.filter((s) => s.state !== "gone");
  const needs = live.filter((s) => s.state === "needs_you").length;
  const working = live.filter((s) => s.state === "working").length;
  setText("f-sessions", `${live.length} live${needs ? ` · ${needs} need you` : working ? ` · ${working} working` : ""}`);
  const badge = $("nav-sessions");
  if (badge) {
    badge.textContent = String(live.length);
    badge.hidden = live.length === 0;
  }
}

function renderRuns(stats: RunStats | null) {
  if (!stats) return;
  const running = (stats.by_status.running ?? 0) + (stats.by_status.queued ?? 0);
  const failed = (stats.by_status.failed ?? 0) + (stats.by_status.timed_out ?? 0);
  setText("f-runs", `${stats.total_runs}${running ? ` · ${running} running` : ""}${failed ? ` · ${failed} failed` : ""}`);
  const badge = $("nav-runs");
  if (badge) {
    badge.textContent = String(running);
    badge.hidden = running === 0;
  }
}

export function startHud() {
  tickClock();
  setInterval(tickClock, 1000);
  document.querySelectorAll(".talk-wave").forEach((n) => waveBars(n, 14, 20));

  const fast = async () => {
    const [cc, sessions] = await Promise.all([
      getJSON<CC>("/api/command-center"),
      getJSON<{ sessions: Session[] }>("/api/sessions"),
    ]);
    renderCC(cc);
    renderSessions(sessions);
  };
  const slow = async () => renderRuns(await getJSON<RunStats>("/api/runs/stats"));

  void fast();
  void slow();
  setInterval(() => { if (!document.hidden) void fast(); }, 5000);
  setInterval(() => { if (!document.hidden) void slow(); }, 30000);
}
