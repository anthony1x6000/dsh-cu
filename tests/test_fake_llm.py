"""Unit tests for the scripted stand-in model used by the desktop CI run."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "ci"))

import fake_llm  # noqa: E402


def _assistant(call_id: str, name: str, args: dict) -> dict:
    return {
        "role": "assistant",
        "content": None,
        "tool_calls": [{"id": call_id, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}],
    }


def _tool(call_id: str, value: object) -> dict:
    text = value if isinstance(value, str) else json.dumps(value)
    return {"role": "tool", "tool_call_id": call_id, "content": text}


STATUS_OK = {"kwin": {"available": True}}
LAUNCHED = {"window": {"id": "{abc}", "caption": "dsh-cu echo"}}


class HistoryTests(unittest.TestCase):
    def test_pairs_calls_with_results_in_order(self) -> None:
        messages = [
            {"role": "system", "content": "x"},
            {"role": "user", "content": "go"},
            _assistant("c1", "cu_status", {}),
            _tool("c1", STATUS_OK),
        ]
        self.assertEqual(fake_llm.parse_history(messages), [("cu_status", {}, json.dumps(STATUS_OK))])

    def test_array_content_parts_are_joined(self) -> None:
        messages = [_assistant("c1", "cu_status", {}), {"role": "tool", "tool_call_id": "c1",
                    "content": [{"type": "text", "text": "a"}, {"type": "text", "text": "b"}]}]
        self.assertEqual(fake_llm.parse_history(messages)[0][2], "ab")


class ScenarioTests(unittest.TestCase):
    def test_first_turn_asks_for_status(self) -> None:
        self.assertEqual(fake_llm.next_action([]), {"tool": "cu_status", "args": {}})

    def test_a_passing_result_advances_and_carries_state(self) -> None:
        history = [("cu_status", {}, json.dumps(STATUS_OK)),
                   ("cu_launch", {}, json.dumps(LAUNCHED))]
        action = fake_llm.next_action(history)
        self.assertEqual(action, {"tool": "cu_window", "args": {"action": "activate", "windowId": "{abc}"}})

    def test_a_failing_check_ends_the_run_with_the_reason(self) -> None:
        action = fake_llm.next_action([("cu_status", {}, json.dumps({"kwin": {"available": False}}))])
        self.assertIn("final", action)
        self.assertTrue(action["final"].startswith("SCENARIO FAILED at status"))

    def test_a_non_json_result_fails_instead_of_crashing(self) -> None:
        action = fake_llm.next_action([("cu_status", {}, "tool error: bridge exited")])
        self.assertTrue(action["final"].startswith("SCENARIO FAILED at status"))

    def test_a_wrong_tool_in_history_fails(self) -> None:
        action = fake_llm.next_action([("cu_windows", {}, "{}")])
        self.assertIn("expected cu_status", action["final"])

    def test_every_step_passing_ends_with_the_pass_marker(self) -> None:
        results = fake_llm.canned_passing_results()
        history: list = []
        for _ in range(len(fake_llm.STEPS)):
            action = fake_llm.next_action(history)
            self.assertIn("tool", action, action)
            history.append((action["tool"], action["args"], results[len(history)]))
        self.assertEqual(fake_llm.next_action(history), {"final": fake_llm.PASS_MARKER})


class ToolListTests(unittest.TestCase):
    def test_missing_tools_are_named(self) -> None:
        tools = [{"type": "function", "function": {"name": "cu_status", "parameters": {"type": "object"}}}]
        missing = fake_llm.missing_tools(tools)
        self.assertIn("cu_screenshot", missing)
        self.assertNotIn("cu_status", missing)


class DecideTests(unittest.TestCase):
    def test_auxiliary_requests_without_tools_get_plain_text_and_no_verdict(self) -> None:
        action, verdict = fake_llm.decide({"model": "scripted", "messages": [{"role": "user", "content": "title?"}]})
        self.assertEqual(action, {"final": fake_llm.AUX_REPLY})
        self.assertFalse(verdict)

    def test_the_control_model_answers_at_once(self) -> None:
        body = {"model": "control", "tools": [{"type": "function", "function": {"name": "bash"}}], "messages": []}
        action, verdict = fake_llm.decide(body)
        self.assertEqual(action, {"final": fake_llm.CONTROL_REPLY})
        self.assertFalse(verdict)

    def test_scenario_requests_without_cu_tools_fail_with_a_verdict(self) -> None:
        body = {"model": "scripted", "tools": [{"type": "function", "function": {"name": "bash"}}], "messages": []}
        action, verdict = fake_llm.decide(body)
        self.assertTrue(action["final"].startswith("SCENARIO FAILED at tools"))
        self.assertTrue(verdict)

    def test_a_scenario_tool_call_is_not_a_verdict(self) -> None:
        tools = [{"type": "function", "function": {"name": n}} for n in fake_llm.EXPECTED_TOOLS]
        action, verdict = fake_llm.decide({"model": "scripted", "tools": tools, "messages": []})
        self.assertEqual(action["tool"], "cu_status")
        self.assertFalse(verdict)


class StreamTests(unittest.TestCase):
    def test_tool_call_stream_shape(self) -> None:
        chunks = fake_llm.stream_chunks({"tool": "cu_status", "args": {}}, "scripted", call_id="call_1")
        call = chunks[0]["choices"][0]["delta"]["tool_calls"][0]
        self.assertEqual((call["index"], call["id"], call["function"]["name"]), (0, "call_1", "cu_status"))
        self.assertEqual(json.loads(call["function"]["arguments"]), {})
        self.assertEqual(chunks[-2]["choices"][0]["finish_reason"], "tool_calls")
        self.assertEqual(chunks[-1]["choices"], [])
        self.assertIn("usage", chunks[-1])

    def test_final_text_stream_shape(self) -> None:
        chunks = fake_llm.stream_chunks({"final": "done"}, "scripted", call_id="x")
        self.assertEqual(chunks[0]["choices"][0]["delta"]["content"], "done")
        self.assertEqual(chunks[-2]["choices"][0]["finish_reason"], "stop")

    def test_non_stream_completion_shape(self) -> None:
        body = fake_llm.completion({"tool": "cu_status", "args": {}}, "scripted", call_id="call_1")
        message = body["choices"][0]["message"]
        self.assertEqual(message["tool_calls"][0]["function"]["name"], "cu_status")
        self.assertEqual(body["choices"][0]["finish_reason"], "tool_calls")


if __name__ == "__main__":
    unittest.main()
