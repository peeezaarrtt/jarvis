"""Google Gemini, as a second opinion the brain can ask for.

The user wants to be able to say "ask Gemini …" and hear what it thinks. The
brain stays Claude Code on the subscription; this is one tool, `ask_gemini`,
that sends a single prompt to Gemini's REST API and hands back the text.

Three rules hold this file together:

1. **The key never leaves the header.** It goes in `x-goog-api-key`, never in
   the URL, so an exception message or a log line that prints the URL cannot
   leak it — and no error text from here ever echoes the request.
2. **Every call has a deadline**, well inside `jarvis_mcp.TIMEOUT_SEC` (20s);
   see the top of jarvis_mcp.py for what happens past it.
3. **Nothing here decides what is safe to say.** What comes back is another
   model's output and the caller wraps it as untrusted, same as a web page.

No new dependency: `httpx` is already one.
"""
from __future__ import annotations

import asyncio
import logging
import os
from dataclasses import dataclass
from typing import Optional

import httpx

log = logging.getLogger("jarvis.gemini")

API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"

# `gemini-flash-latest` is Google's alias for its current Flash model: quick,
# cheap, and the right size for a spoken answer. Override with GEMINI_MODEL.
DEFAULT_MODEL = "gemini-flash-latest"

# Every attempt together, retry included. The server wraps it in its own,
# slightly longer deadline (server.GEMINI_DEADLINE_SEC).
CALL_TIMEOUT = 14.0

# Gemini answers "503 overloaded" now and then, and the very next request
# usually goes through — the first live call against this key did exactly
# that. So a 503 (or 500/502/504, the same transient shape) gets ONE retry,
# after a short pause, and only if enough of CALL_TIMEOUT is left for a real
# answer. Nothing else is retried: a bad key or a 429 will not fix itself.
RETRY_STATUSES = frozenset({500, 502, 503, 504})
RETRY_PAUSE = 0.6
MIN_RETRY_BUDGET = 5.0

# Long enough for a real answer, short enough that the tool-result cap (1,500
# characters) is not doing all the trimming.
MAX_OUTPUT_TOKENS = 600

# The longest prompt sent. Anything the brain wants to ask fits; a pasted file
# is where the brain should summarise first.
MAX_PROMPT_CHARS = 8000

SYSTEM_INSTRUCTION = (
    "You are being consulted by another assistant on the user's behalf. "
    "Answer directly and concisely in plain prose — no markdown, no lists "
    "unless asked — in a few sentences.")


class GeminiError(Exception):
    """A failure with a `kind` the caller turns into a spoken line."""

    def __init__(self, kind: str, detail: str = ""):
        super().__init__(detail or kind)
        self.kind = kind


@dataclass
class Answer:
    text: str
    model: str
    truncated: bool = False


def api_key() -> str:
    return (os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY") or "").strip()


def model_name() -> str:
    return (os.getenv("GEMINI_MODEL") or DEFAULT_MODEL).strip() or DEFAULT_MODEL


def _extract(data: dict) -> tuple[str, Optional[str]]:
    """(text, finish_reason) from a generateContent response."""
    candidates = data.get("candidates") or []
    if not candidates:
        reason = (data.get("promptFeedback") or {}).get("blockReason")
        raise GeminiError("blocked" if reason else "empty", str(reason or ""))
    first = candidates[0] or {}
    parts = ((first.get("content") or {}).get("parts")) or []
    text = "".join(p.get("text", "") for p in parts
                   if isinstance(p, dict) and not p.get("thought"))
    return text.strip(), first.get("finishReason")


async def ask(prompt: str, *, client: Optional[httpx.AsyncClient] = None) -> Answer:
    """One question to Gemini, one answer back. Raises GeminiError."""
    key = api_key()
    if not key:
        raise GeminiError("no_key")
    prompt = (prompt or "").strip()
    if not prompt:
        raise GeminiError("no_prompt")
    prompt = prompt[:MAX_PROMPT_CHARS]

    model = model_name()
    body = {
        "systemInstruction": {"parts": [{"text": SYSTEM_INSTRUCTION}]},
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {"maxOutputTokens": MAX_OUTPUT_TOKENS},
    }
    headers = {"x-goog-api-key": key, "Content-Type": "application/json"}
    url = f"{API_BASE}/{model}:generateContent"

    own = client is None
    http = client or httpx.AsyncClient(timeout=CALL_TIMEOUT)
    loop = asyncio.get_running_loop()
    deadline = loop.time() + CALL_TIMEOUT
    try:
        for attempt in (1, 2):
            try:
                r = await http.post(url, json=body, headers=headers,
                                    timeout=max(0.1, deadline - loop.time()))
            except httpx.TimeoutException:
                raise GeminiError("timeout")
            except httpx.HTTPError as e:
                log.warning("gemini: request failed: %s", type(e).__name__)
                raise GeminiError("unavailable")
            if (attempt == 1 and r.status_code in RETRY_STATUSES
                    and deadline - loop.time() >= MIN_RETRY_BUDGET + RETRY_PAUSE):
                log.info("gemini: HTTP %s, retrying once", r.status_code)
                await asyncio.sleep(RETRY_PAUSE)
                continue
            break
    finally:
        if own:
            await http.aclose()

    if r.status_code in (401, 403):
        raise GeminiError("bad_key")
    if r.status_code == 404:
        raise GeminiError("bad_model", model)
    if r.status_code == 429:
        raise GeminiError("rate_limited")
    if r.status_code >= 400:
        log.warning("gemini: HTTP %s", r.status_code)
        raise GeminiError("unavailable", f"HTTP {r.status_code}")
    try:
        data = r.json()
    except ValueError:
        raise GeminiError("unavailable", "unreadable response")

    text, finish = _extract(data if isinstance(data, dict) else {})
    if not text:
        raise GeminiError("blocked" if finish == "SAFETY" else "empty")
    return Answer(text=text, model=model, truncated=finish == "MAX_TOKENS")
