"""
tts.py — Fish Audio synthesis, one request per sentence chunk.

The response is streamed so time-to-first-byte can be measured; the chunk is
returned whole because the browser decodes one complete MP3 per chunk.
"""
from __future__ import annotations

import logging
import time
from dataclasses import dataclass
from typing import Optional

import httpx

log = logging.getLogger("jarvis.tts")

FISH_TTS_URL = "https://api.fish.audio/v1/tts"


@dataclass
class SynthResult:
    audio: bytes
    first_byte_sec: float
    total_sec: float


async def synthesize_chunk(text: str, *, api_key: str, voice_id: str,
                           client: Optional[httpx.AsyncClient] = None,
                           latency: str = "balanced", timeout: float = 15.0) -> Optional[SynthResult]:
    text = (text or "").strip()
    if not text or not api_key:
        return None
    own = client is None
    client = client or httpx.AsyncClient(timeout=timeout)
    t0 = time.monotonic()
    first: Optional[float] = None
    buf = bytearray()
    try:
        async with client.stream(
            "POST", FISH_TTS_URL,
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            json={"text": text, "reference_id": voice_id, "format": "mp3", "mp3_bitrate": 128, "latency": latency},
            timeout=timeout,
        ) as resp:
            if resp.status_code != 200:
                log.error(f"TTS {resp.status_code} for {text[:40]!r}")
                return None
            async for part in resp.aiter_bytes():
                if first is None:
                    first = time.monotonic() - t0
                buf.extend(part)
    except (httpx.HTTPError, OSError) as e:
        log.error(f"TTS error: {e}")
        return None
    finally:
        if own:
            try:
                await client.aclose()
            except Exception as e:      # never turn a clean None into an exception
                log.debug(f"TTS client close failed: {e}")
    if not buf:
        return None
    return SynthResult(bytes(buf), first if first is not None else 0.0, time.monotonic() - t0)


async def synthesize_say(text: str, *, voice: str = "Daniel",
                         timeout: float = 15.0) -> Optional[SynthResult]:
    """Free, offline fallback: macOS's built-in `say`, written as a WAV the
    browser's decodeAudioData accepts just like Fish's MP3."""
    import asyncio
    import os
    import tempfile

    text = (text or "").strip()
    if not text:
        return None
    t0 = time.monotonic()
    fd, path = tempfile.mkstemp(suffix=".wav")
    os.close(fd)
    try:
        proc = await asyncio.create_subprocess_exec(
            "say", "-v", voice, "-o", path,
            "--file-format=WAVE", "--data-format=LEI16@22050", "--", text,
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE,
        )
        try:
            _, err = await asyncio.wait_for(proc.communicate(), timeout)
        except asyncio.TimeoutError:
            proc.kill()
            log.error(f"say timed out for {text[:40]!r}")
            return None
        if proc.returncode != 0:
            log.error(f"say failed ({proc.returncode}): {err.decode(errors='replace').strip()}")
            return None
        with open(path, "rb") as f:
            audio = f.read()
    except OSError as e:
        log.error(f"say error: {e}")
        return None
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass
    if not audio:
        return None
    elapsed = time.monotonic() - t0
    return SynthResult(audio, elapsed, elapsed)
