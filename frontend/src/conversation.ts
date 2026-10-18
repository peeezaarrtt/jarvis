/**
 * The Conversation panel and the live caption under the orb.
 *
 * Your words come from the browser's own speech recognition (interim, then
 * final); his come with each audio chunk the server sends (`audio.text`),
 * grouped by utterance so one reply is one message however many sentences
 * it was spoken in. A chunk TTS could not voice (`text`) is shown dashed.
 *
 * Everything is rendered with createElement / textContent — never innerHTML:
 * what he says can quote a web page or a file.
 */

const MAX_MESSAGES = 80;
const CAPTION_LINGER_MS = 2500;

export interface Conversation {
  /** What the recogniser heard; `final` false while it is still guessing. */
  heard(text: string, final: boolean): void;
  /** A piece of his reply. `utt` groups the chunks of one reply. */
  said(text: string, utt: number | null, unvoiced: boolean): void;
  clear(): void;
}

function clock(): string {
  return new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function createConversation(
  list: HTMLElement,
  caption: HTMLElement,
  clearBtn: HTMLElement | null,
): Conversation {
  let interim: HTMLElement | null = null;
  let lastReply: { utt: number; body: HTMLElement } | null = null;
  let captionTimer: number | undefined;

  function nearBottom(): boolean {
    return list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  }

  function scroll(stick: boolean) {
    if (stick) list.scrollTop = list.scrollHeight;
  }

  function message(kind: "you" | "jarvis", text: string, extra = ""): { li: HTMLElement; body: HTMLElement } {
    const li = document.createElement("li");
    li.className = `msg ${kind}${extra ? " " + extra : ""}`;
    const who = document.createElement("div");
    who.className = "who";
    const name = document.createElement("span");
    name.textContent = kind === "you" ? "YOU" : "THANDIWE";
    const time = document.createElement("time");
    time.textContent = clock();
    who.append(name, time);
    const body = document.createElement("div");
    body.className = "said";
    body.textContent = text;
    li.append(who, body);
    list.append(li);
    while (list.children.length > MAX_MESSAGES) list.firstElementChild?.remove();
    return { li, body };
  }

  function showCaption(text: string, linger: boolean) {
    caption.textContent = text;
    caption.classList.toggle("show", text !== "");
    clearTimeout(captionTimer);
    if (linger) {
      captionTimer = window.setTimeout(() => caption.classList.remove("show"), CAPTION_LINGER_MS);
    }
  }

  clearBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    api.clear();
  });

  const api: Conversation = {
    heard(text, final) {
      text = text.trim();
      if (!text) return;
      const stick = nearBottom();
      if (final) {
        if (interim) {
          interim.classList.remove("interim");
          interim.querySelector(".said")!.textContent = text;
          interim = null;
        } else {
          message("you", text);
        }
        lastReply = null;   // his next words start a new reply
        showCaption(text, true);
      } else {
        if (interim) interim.querySelector(".said")!.textContent = text;
        else interim = message("you", text, "interim").li;
        showCaption(text, false);
      }
      scroll(stick);
    },

    said(text, utt, unvoiced) {
      text = text.trim();
      if (!text) return;
      const stick = nearBottom();
      if (!unvoiced && utt !== null && Number.isFinite(utt) && lastReply && lastReply.utt === utt) {
        lastReply.body.textContent = `${lastReply.body.textContent} ${text}`;
      } else {
        const { body } = message("jarvis", text, unvoiced ? "unvoiced" : "");
        lastReply = !unvoiced && utt !== null && Number.isFinite(utt) ? { utt, body } : null;
      }
      scroll(stick);
    },

    clear() {
      list.replaceChildren();
      interim = null;
      lastReply = null;
      showCaption("", false);
    },
  };
  return api;
}
