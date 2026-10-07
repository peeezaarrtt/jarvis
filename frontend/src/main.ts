/**
 * JARVIS — Main entry point.
 *
 * Wires together the orb visualization, WebSocket communication,
 * speech recognition, and audio playback into a single experience.
 */

import { createOrb, type OrbState } from "./orb";
import { createVoiceInput, createAudioPlayer, createMicMonitor } from "./voice";
import { createSocket } from "./ws";
import { openSettings, checkFirstTimeSetup } from "./settings";
import { createConversation } from "./conversation";
import { startHud } from "./hud";
import "./style.css";

// ---------------------------------------------------------------------------
// State machine
// ---------------------------------------------------------------------------

type State = "idle" | "listening" | "thinking" | "speaking" | "compacting";
let currentState: State = "idle";
let isMuted = false;

const statusEl = document.getElementById("status-text")!;
const errorEl = document.getElementById("error-text")!;
const stateChip = document.getElementById("state-chip")!;
const voiceStateEl = document.getElementById("voice-state");

let errorTimer: number | undefined;
function showError(msg: string) {
  errorEl.textContent = msg;
  errorEl.classList.add("show");
  clearTimeout(errorTimer);
  errorTimer = window.setTimeout(() => {
    errorEl.classList.remove("show");
  }, 5000);
}

/** One line under the orb. Empty text hides the chip unless he is busy. */
function setStatusText(text: string) {
  statusEl.textContent = text;
  stateChip.classList.toggle("has-text", text !== "");
}

function updateStatus(state: State) {
  const labels: Record<State, string> = {
    idle: "",
    listening: "Listening",
    thinking: "Thinking",
    speaking: "Speaking",
    compacting: "",          // the notice carries the words; the chip carries the state
  };
  const shown = isMuted && state === "idle" ? "muted" : state;
  stateChip.dataset.state = shown;
  setStatusText(isMuted && state === "idle" ? "Muted" : labels[state]);
  if (voiceStateEl) {
    voiceStateEl.className = `voice-state ${shown}`;
    voiceStateEl.textContent =
      shown === "muted" ? "Muted" :
      shown === "listening" ? "Listening…" :
      shown === "thinking" ? "Thinking…" :
      shown === "speaking" ? "Speaking" :
      shown === "compacting" ? "Tidying up…" : "Idle";
  }
  document.getElementById("convo-live")!.hidden = !(shown === "listening" || shown === "speaking");
}

// ---------------------------------------------------------------------------
// Init components
// ---------------------------------------------------------------------------

const convo = createConversation(
  document.getElementById("captions")!,
  document.getElementById("live-caption")!,
  document.getElementById("convo-clear"),
);
startHud();

const canvas = document.getElementById("orb-canvas") as HTMLCanvasElement;
const orb = createOrb(canvas);

const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
const WS_URL = `${wsProto}//${window.location.host}/ws/voice`;
const socket = createSocket(WS_URL);

const audioPlayer = createAudioPlayer();
orb.setAnalyser(audioPlayer.getAnalyser());

let muteMicDuringSpeech = false;
const MIC_RESUME_DELAY_MS = 1200;
let micResumeTimer: number | undefined;

function transition(newState: State) {
  if (newState === currentState) return;
  currentState = newState;
  const btn = document.getElementById("hush");
  if (btn) (btn as HTMLButtonElement).hidden = newState !== "speaking";
  orb.setState(newState as OrbState);
  updateStatus(newState);

  if (isMuted) return;
  clearTimeout(micResumeTimer);
  if (newState === "speaking" && muteMicDuringSpeech) {
    voiceInput.pause();
  } else if (muteMicDuringSpeech) {
    // His last words are still in the room (speaker tail, reverb) for about a
    // second after playback ends; resuming at once hears them as the user.
    micResumeTimer = window.setTimeout(() => {
      if (!isMuted && currentState !== "speaking") voiceInput.resume();
    }, MIC_RESUME_DELAY_MS);
  } else {
    voiceInput.resume();
  }
}


// ---------------------------------------------------------------------------
// Voice input
// ---------------------------------------------------------------------------

const voiceInput = createVoiceInput(
  (text: string) => {
    // The server decides whether this is echo, a barge-in, or a new turn.
    micMonitor.sawSpeech();
    socket.send({ type: "transcript", text, isFinal: true });
    convo.heard(text, true);
  },
  (text: string) => {
    micMonitor.sawSpeech();
    socket.send({ type: "interim", text });
    convo.heard(text, false);
  },
  (msg: string) => {
    showError(msg);
  },
  (event: string) => {
    // Mirror the recogniser's lifecycle to the server log. Going deaf is a
    // browser-side failure the server cannot otherwise see at all, and the
    // console it used to be confined to is never open when it happens.
    socket.send({ type: "mic", text: event });
  }
);

// A live meter for the microphone itself. If this moves when you speak, the
// microphone is working — whatever else is or is not happening. It answers
// "is it even hearing me?" without a log, a console or anyone to ask.
const micDot = document.getElementById("mic-level") ?? (() => {
  const d = document.createElement("div");
  d.id = "mic-level";
  d.className = "mic-meter";
  document.body.appendChild(d);
  return d;
})();

const micMonitor = createMicMonitor(
  (level: number) => {
    const pct = Math.min(100, Math.round(level * 900));
    micDot.style.setProperty("--level", `${pct}%`);
    micDot.classList.toggle("is-hot", level > 0.02);
  },
  (event: string) => {
    socket.send({ type: "mic", text: event });
    // Proven deaf: sound going in, nothing coming out. Do not wait for the
    // rotation timer to happen along — measured once at 21 seconds, all of
    // it lost. Rebuild the recogniser now.
    if (event.startsWith("DEAF")) voiceInput.restart("deaf: audio in, no results");
  }
);

// ── stopping him ──────────────────────────────────────────────────────────
// Escape, or the button that appears while he is talking. Not a spoken word:
// his voice comes back through the microphone garbled, and a mis-hear that
// looked like "stop" would cut him off at random. A keystroke cannot be
// misheard.
const hushBtn = document.createElement("button");
hushBtn.id = "hush";
hushBtn.type = "button";
hushBtn.textContent = "Stop";
hushBtn.title = "Stop speaking (Esc)";
hushBtn.hidden = true;
(document.getElementById("stage") ?? document.body).appendChild(hushBtn);

function hush() {
  if (currentState !== "speaking") return;
  // Locally first: the round trip is real and silence should be instant.
  audioPlayer.stop();
  socket.send({ type: "hush" });
  transition(isMuted ? "idle" : "listening");
}

hushBtn.addEventListener("click", hush);
function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
}

window.addEventListener("keydown", (e: KeyboardEvent) => {
  if (e.key === "Escape") { e.preventDefault(); hush(); return; }
  if ((e.key === "m" || e.key === "M") && !e.metaKey && !e.ctrlKey && !e.altKey
      && !isTyping(e.target)) {
    e.preventDefault();
    toggleMute();
  }
});

audioPlayer.onPlayed((utt, idx) => {
  socket.send({ type: "played", utt, idx });
});

// End of speech is the server's call (`status: idle` after every chunk is
// acked); a transient empty queue mid-utterance must not flip the UI.
audioPlayer.onFinished(() => {});

audioPlayer.onNeedsGesture(() => {
  showError("Click anywhere to enable audio");
});

// ---------------------------------------------------------------------------
// WebSocket messages
// ---------------------------------------------------------------------------

socket.onMessage((msg) => {
  const type = msg.type as string;

  if (type === "config") {
    muteMicDuringSpeech = Boolean(msg.muteMicDuringSpeech);
  } else if (type === "audio") {
    const data = msg.data as string;
    if (data) {
      if (currentState !== "speaking") transition("speaking");
      audioPlayer.enqueue(data, Number(msg.utt), Number(msg.idx));
    }
    if (msg.text) {
      console.log("[JARVIS]", msg.text);
      convo.said(String(msg.text), Number(msg.utt), false);
    }
  } else if (type === "stop") {
    audioPlayer.stop();
    transition(isMuted ? "idle" : "listening");
  } else if (type === "drop_queued") {
    audioPlayer.dropQueued();
  } else if (type === "status") {
    const state = msg.state as string;
    if (state === "thinking") transition("thinking");
    else if (state === "speaking") transition("speaking");
    else if (state === "compacting") transition("compacting");
    else if (state === "idle") transition(isMuted ? "idle" : "listening");
  } else if (type === "text") {
    // A chunk TTS could not voice: show it instead of losing it
    console.log("[JARVIS]", msg.text);
    convo.said(String(msg.text), null, true);
  } else if (type === "notice") {
    // Shown, never spoken. The server sends one when it is about to be busy
    // for a few seconds (a context rotation), and an empty string to clear it.
    // Without it the pause looks like a crash.
    const text = String(msg.text ?? "");
    if (text) setStatusText(text);
    else updateStatus(currentState);
    if (text) console.log("[notice]", text);
  }
});

// ---------------------------------------------------------------------------
// Kick off
// ---------------------------------------------------------------------------

// Start listening after a brief delay for the orb to render
setTimeout(() => {
  voiceInput.start();
  if (currentState !== "speaking") transition("listening");
}, 1000);

// Resume AudioContext on ANY user interaction (browser autoplay policy)
function ensureAudioContext() {
  const ctx = audioPlayer.getAnalyser().context as AudioContext;
  if (ctx.state === "suspended") {
    ctx.resume().then(() => console.log("[audio] context resumed"));
  }
}
document.addEventListener("click", ensureAudioContext);
document.addEventListener("touchstart", ensureAudioContext);
document.addEventListener("keydown", ensureAudioContext, { once: true });

// Try to resume audio context on load
ensureAudioContext();

// ---------------------------------------------------------------------------
// UI Controls
// ---------------------------------------------------------------------------

const btnMute = document.getElementById("btn-mute")!;
const btnMenu = document.getElementById("btn-menu")!;
const menuDropdown = document.getElementById("menu-dropdown")!;
const btnRestart = document.getElementById("btn-restart")!;
const muteHint = document.getElementById("mute-hint");

function toggleMute() {
  isMuted = !isMuted;
  btnMute.classList.toggle("muted", isMuted);
  btnMute.setAttribute("aria-pressed", String(isMuted));
  btnMute.title = isMuted ? "Unmute microphone (M)" : "Mute microphone (M)";
  document.body.classList.toggle("is-muted", isMuted);
  if (muteHint) muteHint.textContent = isMuted ? "Tap to unmute" : "Tap to mute";
  if (isMuted) {
    voiceInput.pause();
    // Force the label even when already idle: "muted" is shown, not a state.
    currentState = "listening";
    transition("idle");
  } else {
    voiceInput.resume();
    transition("listening");
  }
}

btnMute.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleMute();
});

function setMenu(open: boolean) {
  menuDropdown.style.display = open ? "block" : "none";
  btnMenu.setAttribute("aria-expanded", String(open));
}

btnMenu.addEventListener("click", (e) => {
  e.stopPropagation();
  setMenu(menuDropdown.style.display === "none");
});

document.addEventListener("click", () => setMenu(false));

btnRestart.addEventListener("click", async (e) => {
  e.stopPropagation();
  setMenu(false);
  setStatusText("Restarting…");
  try {
    await fetch("/api/restart", { method: "POST" });
    // Wait a few seconds then reload
    setTimeout(() => window.location.reload(), 4000);
  } catch {
    setStatusText("Restart failed");
  }
});

// Settings button
const btnSettings = document.getElementById("btn-settings")!;
btnSettings.addEventListener("click", (e) => {
  e.stopPropagation();
  setMenu(false);
  openSettings();
});

// First-time setup detection — check after a short delay for server readiness
setTimeout(() => {
  checkFirstTimeSetup();
}, 2000);
