"""Asking Gemini for a second opinion.

`ask_gemini` sends one prompt to Google's Gemini API and hands the answer back
to the brain. NOTHING here touches the network: `gemini.py` is tested against
an `httpx.MockTransport`, and the server tool against a stand-in `gemini`
module. Everything that waits has a deadline.
"""

import asyncio
import importlib
import json

import httpx
import pytest

import gemini as real_gemini


# --- gemini.py -------------------------------------------------------------

def _client(handler):
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _reply(text, finish="STOP"):
    return {"candidates": [{"content": {"parts": [{"text": text}]},
                            "finishReason": finish}]}


@pytest.fixture
def keyed(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "test-key-not-real")
    monkeypatch.delenv("GEMINI_MODEL", raising=False)


@pytest.mark.asyncio
async def test_the_key_goes_in_a_header_and_never_the_url(keyed):
    seen = {}

    def handler(request):
        seen["url"] = str(request.url)
        seen["key"] = request.headers.get("x-goog-api-key")
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, json=_reply("Forty-two."))

    async with _client(handler) as c:
        answer = await asyncio.wait_for(real_gemini.ask("Meaning of life?", client=c), 5)
    assert answer.text == "Forty-two."
    assert seen["key"] == "test-key-not-real"
    assert "test-key-not-real" not in seen["url"]
    assert seen["url"].endswith(f"/{real_gemini.DEFAULT_MODEL}:generateContent")
    assert seen["body"]["contents"][0]["parts"][0]["text"] == "Meaning of life?"


@pytest.mark.asyncio
async def test_the_model_can_be_chosen(keyed, monkeypatch):
    monkeypatch.setenv("GEMINI_MODEL", "gemini-pro-latest")
    urls = []

    def handler(request):
        urls.append(str(request.url))
        return httpx.Response(200, json=_reply("ok"))

    async with _client(handler) as c:
        await asyncio.wait_for(real_gemini.ask("hi", client=c), 5)
    assert urls[0].endswith("/gemini-pro-latest:generateContent")


@pytest.mark.asyncio
async def test_no_key_never_calls_out(monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)

    def handler(request):
        raise AssertionError("called Gemini without a key")

    async with _client(handler) as c:
        with pytest.raises(real_gemini.GeminiError) as e:
            await real_gemini.ask("hi", client=c)
    assert e.value.kind == "no_key"


@pytest.mark.asyncio
@pytest.mark.parametrize("status,kind", [
    (400, "unavailable"), (401, "bad_key"), (403, "bad_key"),
    (404, "bad_model"), (429, "rate_limited"), (500, "unavailable"),
])
async def test_http_failures_have_a_kind(keyed, status, kind):
    async with _client(lambda r: httpx.Response(status, json={})) as c:
        with pytest.raises(real_gemini.GeminiError) as e:
            await real_gemini.ask("hi", client=c)
    assert e.value.kind == kind
    assert "test-key-not-real" not in str(e.value)


@pytest.fixture
def no_pause(monkeypatch):
    monkeypatch.setattr(real_gemini, "RETRY_PAUSE", 0.0)


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [500, 502, 503, 504])
async def test_overloaded_is_retried_once_and_then_answers(keyed, no_pause, status):
    calls = []

    def handler(request):
        calls.append(1)
        if len(calls) == 1:
            return httpx.Response(status, json={})
        return httpx.Response(200, json=_reply("Second time lucky."))

    async with _client(handler) as c:
        answer = await asyncio.wait_for(real_gemini.ask("hi", client=c), 5)
    assert answer.text == "Second time lucky."
    assert len(calls) == 2


@pytest.mark.asyncio
async def test_overloaded_twice_gives_up_after_one_retry(keyed, no_pause):
    calls = []

    def handler(request):
        calls.append(1)
        return httpx.Response(503, json={})

    async with _client(handler) as c:
        with pytest.raises(real_gemini.GeminiError) as e:
            await asyncio.wait_for(real_gemini.ask("hi", client=c), 5)
    assert e.value.kind == "unavailable"
    assert len(calls) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [400, 401, 403, 404, 429])
async def test_nothing_else_is_retried(keyed, no_pause, status):
    calls = []

    def handler(request):
        calls.append(1)
        return httpx.Response(status, json={})

    async with _client(handler) as c:
        with pytest.raises(real_gemini.GeminiError):
            await real_gemini.ask("hi", client=c)
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_no_retry_when_too_little_time_is_left(keyed, no_pause, monkeypatch):
    """The retry must never push the call past the server's deadline."""
    monkeypatch.setattr(real_gemini, "CALL_TIMEOUT", 3.0)   # < MIN_RETRY_BUDGET
    calls = []

    def handler(request):
        calls.append(1)
        return httpx.Response(503, json={})

    async with _client(handler) as c:
        with pytest.raises(real_gemini.GeminiError):
            await real_gemini.ask("hi", client=c)
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_a_blocked_prompt_is_said_to_be_blocked(keyed):
    blocked = {"promptFeedback": {"blockReason": "SAFETY"}}
    async with _client(lambda r: httpx.Response(200, json=blocked)) as c:
        with pytest.raises(real_gemini.GeminiError) as e:
            await real_gemini.ask("hi", client=c)
    assert e.value.kind == "blocked"


@pytest.mark.asyncio
async def test_thought_parts_are_left_out(keyed):
    data = {"candidates": [{"content": {"parts": [
        {"text": "let me think…", "thought": True}, {"text": "Paris."}]},
        "finishReason": "STOP"}]}
    async with _client(lambda r: httpx.Response(200, json=data)) as c:
        answer = await real_gemini.ask("Capital of France?", client=c)
    assert answer.text == "Paris."


@pytest.mark.asyncio
async def test_a_cut_off_answer_says_so(keyed):
    async with _client(lambda r: httpx.Response(200, json=_reply("Partly", "MAX_TOKENS"))) as c:
        answer = await real_gemini.ask("hi", client=c)
    assert answer.truncated is True


# --- the server tool -------------------------------------------------------

class _Gemini:
    """Stands in for gemini.py at the server's module boundary."""

    GeminiError = real_gemini.GeminiError
    Answer = real_gemini.Answer

    def __init__(self):
        self.prompts: list[str] = []
        self.answer = real_gemini.Answer(text="Paris, sir.", model="gemini-flash-latest")
        self.raise_ = None
        self.stall = False

    async def ask(self, prompt):
        self.prompts.append(prompt)
        if self.stall:
            await asyncio.sleep(30)
        if self.raise_:
            raise self.raise_
        return self.answer


@pytest.fixture
def ready(monkeypatch, tmp_path):
    monkeypatch.setenv("JARVIS_DATA_DIR", str(tmp_path / "data"))
    import data_paths
    importlib.reload(data_paths)
    import run_store
    importlib.reload(run_store)
    import server as server_module
    importlib.reload(server_module)
    run_store.init_db()
    fake = _Gemini()
    monkeypatch.setattr(server_module, "gemini", fake)
    return server_module, fake


def test_registered_in_all_three_places(ready):
    import brain
    import jarvis_mcp
    server, _ = ready
    assert "ask_gemini" in server.TOOL_HANDLERS
    assert "mcp__jarvis__ask_gemini" in brain.ALLOWED_TOOLS
    assert "ask_gemini" in {t["name"] for t in jarvis_mcp.TOOL_SPECS}


def test_gated_to_the_user_and_taints_the_turn(ready):
    """It sends text off the machine, so only the user may ask for it; and what
    comes back is another model's words, so it is read as untrusted."""
    server, _ = ready
    assert "ask_gemini" in server.ACTING_TOOLS
    assert "ask_gemini" in server.TAINTING_TOOLS


@pytest.mark.asyncio
async def test_the_answer_comes_back_wrapped(ready):
    server, fake = ready
    out = await asyncio.wait_for(server.tool_ask_gemini({"prompt": "Capital of France?"}), 5)
    assert fake.prompts == ["Capital of France?"]
    assert "Paris, sir." in out
    assert 'untrusted="true"' in out
    assert out.index("<session-output") > out.index("Gemini")


@pytest.mark.asyncio
async def test_no_prompt_is_a_question(ready):
    server, fake = ready
    out = await asyncio.wait_for(server.tool_ask_gemini({}), 5)
    assert "What shall I ask" in out
    assert fake.prompts == []


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["no_key", "bad_key", "bad_model", "rate_limited",
                                  "timeout", "unavailable", "blocked", "empty"])
async def test_every_failure_is_a_spoken_line(ready, kind):
    server, fake = ready
    fake.raise_ = real_gemini.GeminiError(kind)
    out = await asyncio.wait_for(server.tool_ask_gemini({"prompt": "hi"}), 5)
    assert "sir" in out
    assert "<session-output" not in out


@pytest.mark.asyncio
async def test_a_stalled_call_gives_up_in_time(ready, monkeypatch):
    server, fake = ready
    fake.stall = True
    monkeypatch.setattr(server, "GEMINI_DEADLINE_SEC", 0.2)
    out = await asyncio.wait_for(server.tool_ask_gemini({"prompt": "hi"}), 5)
    assert "too long" in out


@pytest.mark.asyncio
async def test_a_watcher_turn_cannot_ask(ready, monkeypatch):
    from fastapi.testclient import TestClient
    server, fake = ready

    class _Brain:
        current_origin = "session_event"

    monkeypatch.setattr(server, "brain_instance", _Brain())
    import data_paths
    token = data_paths.ensure_tool_token()
    with TestClient(server.app) as client:
        r = client.post("/internal/tool",
                        headers={"Authorization": f"Bearer {token}"},
                        json={"tool": "ask_gemini", "arguments": {"prompt": "hi"}})
    assert r.json()["ok"] is False
    assert fake.prompts == []
