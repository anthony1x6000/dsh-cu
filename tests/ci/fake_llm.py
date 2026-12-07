"""Scripted stand-in for the model, so CI drives dsh-cu through real DSH without an API key.

It speaks the OpenAI Chat Completions protocol (streaming and not) on
``127.0.0.1:$FAKE_LLM_PORT/v1``. DSH sends it ordinary requests; it answers each
with the next scripted ``cu_*`` tool call, after checking the previous tool
result the way a model would read it. The server is stateless: every decision
is replayed from the request's own message history, so DSH retries are safe.

The run ends with a final assistant message: ``PASS_MARKER`` when every step's
check held, otherwise ``SCENARIO FAILED at <step>: <reason>``. The same verdict
is appended to ``$FAKE_LLM_VERDICT`` (JSON lines) for the CI step to assert.
"""

from __future__ import annotations

import json
import os
import sys
import time
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable

PASS_MARKER = "SCENARIO PASSED"
ECHO_APP = os.environ.get("DSH_CU_ECHO_APP", str(Path(__file__).with_name("echo_app.py")))
TITLE = "dsh-cu echo"
TYPED = "hi"

EXPECTED_TOOLS = (
    "cu_status", "cu_windows", "cu_window", "cu_screenshot", "cu_mouse", "cu_keyboard",
    "cu_a11y_tree", "cu_a11y_find", "cu_a11y_invoke", "cu_a11y_windows", "cu_launch",
    "cu_flatpak", "cu_batch", "cu_clipboard",
)


class CheckFailed(Exception):
    """A tool result did not show what the step needed."""


@dataclass(frozen=True)
class Step:
    name: str
    tool: str
    args: Callable[[dict], dict]
    check: Callable[[Any, dict], None]
    json_result: bool = True


def _require(condition: object, message: str) -> None:
    if not condition:
        raise CheckFailed(message)


def _check_status(data: Any, _state: dict) -> None:
    _require(data["kwin"]["available"] is True, f"KWin unavailable: {data['kwin']}")


def _check_launch(data: Any, state: dict) -> None:
    window = data.get("window")
    _require(window, f"no window appeared: {data.get('note')}")
    state["windowId"] = window["id"]


def _check_ok(data: Any, _state: dict) -> None:
    _require(isinstance(data, dict), f"unexpected result {data!r}")


def _caption_check(fragment: str) -> Callable[[Any, dict], None]:
    def check(data: Any, _state: dict) -> None:
        captions = [w.get("caption", "") for w in data.get("windows", [])]
        _require(any(fragment in c for c in captions), f"no caption contains {fragment!r}: {captions}")
    return check


def _check_button(data: Any, state: dict) -> None:
    mapped = [m for m in data.get("matches", []) if m.get("rect")]
    _require(mapped, f"no 'Click me' element with coordinates: {data}")
    rect = mapped[0]["rect"]
    state["click"] = {"x": rect["x"] + rect["width"] // 2, "y": rect["y"] + rect["height"] // 2}


def _check_screenshot(text: Any, _state: dict) -> None:
    _require(isinstance(text, str) and text.startswith("Saved "), f"no capture: {text!r}")
    _require("warning:" not in text, f"capture has a warning: {text}")


STEPS: tuple[Step, ...] = (
    Step("status", "cu_status", lambda _s: {}, _check_status),
    Step("launch", "cu_launch",
         lambda _s: {"command": "python3", "args": [ECHO_APP], "windowMatch": TITLE, "waitMs": 30000},
         _check_launch),
    Step("activate", "cu_window", lambda s: {"action": "activate", "windowId": s["windowId"]}, _check_ok),
    Step("type", "cu_keyboard", lambda _s: {"action": "type", "text": TYPED}, _check_ok),
    Step("typed-caption", "cu_windows", lambda _s: {"waitFor": f"[{TYPED}]", "waitMs": 10000},
         _caption_check(f"[{TYPED}]")),
    Step("find-button", "cu_a11y_find",
         lambda s: {"query": "Click me", "windowId": s["windowId"], "waitMs": 10000}, _check_button),
    Step("click", "cu_mouse", lambda s: {"action": "click", **s["click"]}, _check_ok),
    Step("clicked-caption", "cu_windows", lambda _s: {"waitFor": "[clicked]", "waitMs": 10000},
         _caption_check("[clicked]")),
    Step("screenshot", "cu_screenshot", lambda s: {"target": "window", "windowId": s["windowId"]},
         _check_screenshot, json_result=False),
)


def canned_passing_results() -> list[str]:
    """Results that satisfy every step, for unit tests of the replay logic."""
    rect = {"x": 10, "y": 20, "width": 100, "height": 30}
    values: list[Any] = [
        {"kwin": {"available": True}},
        {"window": {"id": "{abc}", "caption": TITLE}},
        {"window": {"id": "{abc}"}},
        {"typed": TYPED},
        {"windows": [{"caption": f"{TITLE} [{TYPED}]"}]},
        {"matches": [{"name": "Click me", "rect": rect}]},
        {"ok": True},
        {"windows": [{"caption": f"{TITLE} [clicked]"}]},
        "Saved /tmp/w.jpg\nbackend ScreenShot2; 480x240px",
    ]
    return [v if isinstance(v, str) else json.dumps(v) for v in values]


def _content_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(part.get("text", "") for part in content if isinstance(part, dict))
    return ""


def parse_history(messages: list[dict]) -> list[tuple[str, dict, str]]:
    """(tool, args, result text) for every answered tool call, in order."""
    results = {m.get("tool_call_id"): _content_text(m.get("content")) for m in messages if m.get("role") == "tool"}
    history = []
    for message in messages:
        for call in message.get("tool_calls") or []:
            if call["id"] in results:
                raw = call["function"].get("arguments") or "{}"
                history.append((call["function"]["name"], json.loads(raw), results[call["id"]]))
    return history


def next_action(history: list[tuple[str, dict, str]]) -> dict:
    """Replay the scenario over ``history``: the next tool call, or the final verdict."""
    state: dict = {}
    for index, step in enumerate(STEPS):
        if index == len(history):
            return {"tool": step.tool, "args": step.args(state)}
        tool, _args, text = history[index]
        if tool != step.tool:
            return {"final": f"SCENARIO FAILED at {step.name}: expected {step.tool}, history has {tool}"}
        try:
            value = json.loads(text) if step.json_result else text
            step.check(value, state)
        except (CheckFailed, ValueError, KeyError, TypeError) as exc:
            return {"final": f"SCENARIO FAILED at {step.name}: {type(exc).__name__}: {exc} | result: {text[:600]}"}
    return {"final": PASS_MARKER}


def missing_tools(tools: list[dict]) -> list[str]:
    offered = {t.get("function", {}).get("name") for t in tools}
    return [name for name in EXPECTED_TOOLS if name not in offered]


def _chunk(model: str, delta: dict | None, finish: str | None) -> dict:
    return {"id": "chatcmpl-fake", "object": "chat.completion.chunk", "created": int(time.time()), "model": model,
            "choices": [{"index": 0, "delta": delta or {}, "finish_reason": finish}]}


USAGE = {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}


def stream_chunks(action: dict, model: str, call_id: str) -> list[dict]:
    """The SSE ``data:`` payloads for one answer."""
    if "tool" in action:
        call = {"index": 0, "id": call_id, "type": "function",
                "function": {"name": action["tool"], "arguments": json.dumps(action["args"])}}
        body = [_chunk(model, {"role": "assistant", "content": None, "tool_calls": [call]}, None),
                _chunk(model, None, "tool_calls")]
    else:
        body = [_chunk(model, {"role": "assistant", "content": action["final"]}, None), _chunk(model, None, "stop")]
    tail = {"id": "chatcmpl-fake", "object": "chat.completion.chunk", "created": int(time.time()),
            "model": model, "choices": [], "usage": USAGE}
    return [*body, tail]


def completion(action: dict, model: str, call_id: str) -> dict:
    """A non-streaming chat.completion body for one answer."""
    if "tool" in action:
        message = {"role": "assistant", "content": None, "tool_calls": [
            {"id": call_id, "type": "function",
             "function": {"name": action["tool"], "arguments": json.dumps(action["args"])}}]}
        finish = "tool_calls"
    else:
        message, finish = {"role": "assistant", "content": action["final"]}, "stop"
    return {"id": "chatcmpl-fake", "object": "chat.completion", "created": int(time.time()), "model": model,
            "choices": [{"index": 0, "message": message, "finish_reason": finish}], "usage": USAGE}


AUX_REPLY = "CI session"
CONTROL_REPLY = "CONTROL OK"


def decide(body: dict) -> tuple[dict, bool]:
    """The answer for one request, and whether it is the scenario's verdict.

    Requests that offer no tools are DSH's own side calls (session titles and
    the like); the ``control`` model answers at once, for a run without dsh-cu.
    """
    tools = body.get("tools") or []
    if not tools:
        return {"final": AUX_REPLY}, False
    if body.get("model") == "control":
        return {"final": CONTROL_REPLY}, False
    missing = missing_tools(tools)
    if missing:
        return {"final": f"SCENARIO FAILED at tools: DSH did not offer {missing}"}, True
    action = next_action(parse_history(body.get("messages") or []))
    return action, "final" in action


class Handler(BaseHTTPRequestHandler):
    def _json(self, payload: dict, status: int = 200) -> None:
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:  # noqa: N802 - http.server API
        self._json({"object": "list", "data": [{"id": "scripted", "object": "model", "owned_by": "ci"}]})

    def do_POST(self) -> None:  # noqa: N802 - http.server API
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        model = body.get("model", "scripted")
        action, is_verdict = decide(body)
        call_id = f"call_{len(parse_history(body.get('messages') or []))}"
        print(f"fake-llm: [{model}] {json.dumps(action)[:300]}", file=sys.stderr, flush=True)
        if is_verdict and (path := os.environ.get("FAKE_LLM_VERDICT")):
            with open(path, "a", encoding="utf-8") as out:
                out.write(json.dumps({"verdict": action["final"]}) + "\n")
        if not body.get("stream"):
            self._json(completion(action, model, call_id))
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        for chunk in stream_chunks(action, model, call_id):
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()

    def log_message(self, *_args: Any) -> None:
        pass


if __name__ == "__main__":
    port = int(os.environ.get("FAKE_LLM_PORT", "18080"))
    print(f"fake-llm: listening on 127.0.0.1:{port}", file=sys.stderr, flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
