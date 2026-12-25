"""Unit tests for the parts of the bridge that decide things.

These cover the pure logic that a live desktop cannot easily provoke: flatpak
cgroup identity, the evdev text plan and chord parsing, the KWin script
renderer, the AT-SPI top-level matching rules and their fail-closed reasons, and
the screenshot mapping decisions. Run with:

    python3 -m unittest discover -s tests -p 'test_*.py' -v

The live behaviour is covered separately by tests/integration.py.
"""

from __future__ import annotations

import io
import os
import socket
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "python"))

from dsh_cu_bridge import atspi, eis, flatpak, idle, keys, kwin, leases, rpc, session, shot, status, wait, wake  # noqa: E402


def _window_matches(window: dict, **filters: str) -> bool:
    """The bridge's window filter; imported lazily to skip mounting the ops."""
    from dsh_cu_bridge.__main__ import _window_matches as matches

    return matches(window, **filters)


class PollUntilTests(unittest.TestCase):
    """Waiting is a budget, not a fixed sleep: it must stop the moment it can."""

    @staticmethod
    def _clock(*times: float):
        remaining = list(times)
        return lambda: remaining.pop(0) if remaining else times[-1]

    def test_a_ready_first_probe_never_sleeps(self) -> None:
        slept: list[float] = []
        value, elapsed = wait.poll_until(
            lambda: "here",
            lambda seen: seen == "here",
            10.0,
            clock=self._clock(0.0, 0.5),
            sleep=slept.append,
        )
        self.assertEqual(value, "here")
        self.assertEqual(slept, [])
        self.assertAlmostEqual(elapsed, 0.5)

    def test_it_keeps_probing_until_the_value_is_ready(self) -> None:
        seen = iter(["", "", "ready"])
        slept: list[float] = []
        value, _ = wait.poll_until(
            lambda: next(seen),
            lambda candidate: candidate == "ready",
            10.0,
            interval_s=0.2,
            clock=self._clock(0.0, 0.1, 0.3, 0.4),
            sleep=slept.append,
        )
        self.assertEqual(value, "ready")
        self.assertEqual(slept, [0.2, 0.2])

    def test_a_zero_timeout_probes_once(self) -> None:
        calls: list[int] = []

        def probe() -> int:
            calls.append(1)
            return len(calls)

        value, _ = wait.poll_until(probe, lambda _: False, 0.0, clock=self._clock(0.0, 1.0))
        self.assertEqual(value, 1)
        self.assertEqual(len(calls), 1)

    def test_the_sleep_never_runs_past_the_deadline(self) -> None:
        slept: list[float] = []
        wait.poll_until(
            lambda: False,
            lambda _: False,
            0.3,
            interval_s=5.0,
            clock=self._clock(0.0, 0.1, 0.4),
            sleep=slept.append,
        )
        self.assertEqual(len(slept), 1)
        self.assertLessEqual(slept[0], 0.3)


class WindowMatchTests(unittest.TestCase):
    """The wait filter must match what the listing keeps, or a wait never ends."""

    window = {
        "app": "org.prismlauncher.PrismLauncher",
        "caption": "Minecraft 1.12.2",
        "resourceName": "Minecraft",
    }

    def test_app_caption_and_text_match_case_insensitively(self) -> None:
        self.assertTrue(_window_matches(self.window, app="prism"))
        self.assertTrue(_window_matches(self.window, caption="minecraft 1.12"))
        self.assertTrue(_window_matches(self.window, text="1.12.2"))

    def test_a_non_match_is_rejected(self) -> None:
        self.assertFalse(_window_matches(self.window, text="firefox"))

    def test_no_filters_accepts_every_window(self) -> None:
        self.assertTrue(_window_matches(self.window))


class FlatpakScopeTests(unittest.TestCase):
    """The scope string is the only identity that survives the sandbox."""

    def test_app_id_from_real_scope_paths(self) -> None:
        cases = {
            "/user.slice/user-1000.slice/user@1000.service/app.slice/app-flatpak-com.brave.Browser-441856390.scope":
                "com.brave.Browser",
            "/user.slice/user-1000.slice/user@1000.service/app.slice/app-flatpak-org.vinegarhq.Vinegar-573876804.scope":
                "org.vinegarhq.Vinegar",
            "app-flatpak-com.github.tchx84.Flatseal-1.scope": "com.github.tchx84.Flatseal",
            # An app id containing dashes keeps them: only the trailing counter is stripped.
            "app-flatpak-io.github.celluloid-player.Celluloid-42.scope": "io.github.celluloid-player.Celluloid",
        }
        for scope, expected in cases.items():
            with self.subTest(scope=scope):
                self.assertEqual(flatpak.app_id_from_scope(scope), expected)

    def test_non_flatpak_scopes_are_not_identified(self) -> None:
        for scope in (
            "/user.slice/user-1000.slice/user@1000.service/app.slice/app-org.kde.konsole-96520.scope",
            "/user.slice/user-1000.slice/user@1000.service/app.slice/dsh-subprocess-1.scope",
            "/",
            "",
            None,
        ):
            with self.subTest(scope=scope):
                self.assertIsNone(flatpak.app_id_from_scope(scope))

    def test_scope_unit_requires_the_counter(self) -> None:
        self.assertEqual(flatpak.scope_unit("app-flatpak-com.brave.Browser-1.scope"), "app-flatpak-com.brave.Browser-1.scope")
        self.assertIsNone(flatpak.scope_unit("app-flatpak-com.brave.Browser.scope"))

    def test_instance_keeps_the_counter(self) -> None:
        scope = "/a/b/app-flatpak-com.brave.Browser-441856390.scope"
        self.assertEqual(flatpak.instance_from_scope(scope), "com.brave.Browser-441856390")


class SystemdIdentityTests(unittest.TestCase):
    """The identity path that survives a PID namespace."""

    def test_unit_paths_from_the_real_systemd_resolve(self) -> None:
        cases = {
            "/org/freedesktop/systemd1/unit/app_2dflatpak_2dcom_2ebrave_2eBrowser_2d441856390_2escope":
                "com.brave.Browser",
            "/org/freedesktop/systemd1/unit/app_2dflatpak_2dorg_2evinegarhq_2eVinegar_2d484908348_2escope":
                "org.vinegarhq.Vinegar",
            # A bare unit name works too, so a caller holding either form can use it.
            "app_2dflatpak_2dcom_2ebrave_2eBrowser_2d441856390_2escope": "com.brave.Browser",
            # An escaped underscore inside the app id.
            "app_2dflatpak_2dio_2egithub_2efoo_5fbar_2d7_2escope": "io.github.foo_bar",
        }
        for unit, expected in cases.items():
            with self.subTest(unit=unit):
                self.assertEqual(flatpak.app_id_from_systemd_unit(unit), expected)

    def test_non_flatpak_and_malformed_units_are_not_identified(self) -> None:
        for unit in (
            "/org/freedesktop/systemd1/unit/plasma_2dplasmashell_2eservice",
            "/org/freedesktop/systemd1/unit/app_2dorg_2ekde_2ekonsole_2d96520_2escope",
            # A scope with no instance counter is not a flatpak app scope.
            "app_2dflatpak_2dcom_2ebrave_2eBrowser_2escope",
            "app_2dflatpak_2dcom_2ebrave_2eBrowser_2dnotanumber_2escope",
            "",
        ):
            with self.subTest(unit=unit):
                self.assertIsNone(flatpak.app_id_from_systemd_unit(unit))


class KeyTests(unittest.TestCase):
    """Keycode decisions happen before any input is injected."""

    def test_text_plan_marks_shifted_characters(self) -> None:
        plan = keys.text_plan("aA1!")
        self.assertEqual(plan, [(30, False), (30, True), (2, False), (2, True)])

    def test_text_plan_rejects_unmapped_text_before_typing(self) -> None:
        with self.assertRaises(rpc.BridgeError) as ctx:
            keys.text_plan("naïve")
        self.assertEqual(ctx.exception.code, "NOT_TYPEABLE")
        self.assertIn("ï", ctx.exception.detail["unmapped"])

    def test_parse_chord_orders_modifiers_and_accepts_named_keys(self) -> None:
        self.assertEqual(keys.parse_chord("ctrl+shift+v"), ([29, 42], 47))
        self.assertEqual(keys.parse_chord("Return"), ([], 28))
        self.assertEqual(keys.parse_chord("F5"), ([], 63))

    def test_parse_chord_with_only_a_modifier_presses_that_modifier(self) -> None:
        self.assertEqual(keys.parse_chord("ctrl"), ([], 29))

    def test_parse_chord_rejects_unknown_keys(self) -> None:
        with self.assertRaises(rpc.BridgeError) as ctx:
            keys.parse_chord("ctrl+notakey")
        self.assertEqual(ctx.exception.code, "UNKNOWN_KEY")

    def test_paste_chord_policy(self) -> None:
        self.assertEqual(keys.paste_chord("org.kde.konsole"), "ctrl+shift+v")
        self.assertEqual(keys.paste_chord("com.brave.Browser"), "ctrl+v")
        # A terminal whose binding we do not know must not receive a chord at all.
        self.assertIsNone(keys.paste_chord("some-term"))
        self.assertIsNone(keys.paste_chord("xterm"))
        self.assertIsNone(keys.paste_chord(""))
        self.assertIsNone(keys.paste_chord(None))


class RenderScriptTests(unittest.TestCase):
    """Script rendering must make every value data, never source."""

    def test_values_are_json_literals(self) -> None:
        rendered = kwin._render_script("var t = {window_id}; var q = {needle};", {"window_id": '{x}"y', "needle": "a'b"})
        self.assertEqual(rendered, 'var t = "{x}\\"y"; var q = "a\'b";')

    def test_a_value_cannot_inject_a_placeholder(self) -> None:
        rendered = kwin._render_script("var a = {one}; var b = {two};", {"one": "{two}", "two": "boom"})
        self.assertEqual(rendered, 'var a = "{two}"; var b = "boom";')

    def test_missing_placeholders_are_left_alone(self) -> None:
        self.assertEqual(kwin._render_script("no placeholders", {}), "no placeholders")


class ParseWindowTests(unittest.TestCase):
    """Window records decide what the model sees and what it can address."""

    def _record(self, **overrides: object) -> str:
        import json

        base = {
            "pid": 4242,
            "id": "{abc}",
            "app": "brave-browser",
            "resourceName": "",
            "caption": "Rojo - Creator Store - Brave",
            "normal": True,
            "popup": False,
            "managed": True,
            "deleted": False,
            "desktop": False,
            "dock": False,
            "notification": False,
            "active": True,
            "minimized": False,
            "fullScreen": False,
            "keepAbove": False,
            "closeable": True,
            "moveable": True,
            "resizeable": True,
            "maximizable": True,
            "maximizeMode": "0",
            "output": "HDMI-A-1",
            "desktops": ["1"],
            "frame": [0, 0, 960.5, 1026.4],
            "client": [0, 28, 960, 998],
            "buffer": [-10, -10, 980, 1046],
        }
        base.update(overrides)
        return json.dumps([base])

    def test_geometry_is_rounded_once_and_kind_is_classified(self) -> None:
        parsed = kwin._parse_windows(self._record())
        self.assertEqual(len(parsed), 1)
        window = parsed[0]
        self.assertEqual(window["frame"], [0, 0, 960, 1026])
        self.assertEqual(window["kind"], "normal")
        self.assertTrue(window["active"])

    def test_kind_prefers_the_special_roles(self) -> None:
        self.assertEqual(kwin._parse_windows(self._record(desktop=True))[0]["kind"], "desktop")
        self.assertEqual(kwin._parse_windows(self._record(dock=True))[0]["kind"], "dock")
        self.assertEqual(kwin._parse_windows(self._record(popup=True))[0]["kind"], "popup")

    def test_malformed_records_are_skipped_not_fatal(self) -> None:
        self.assertEqual(kwin._parse_windows("[]"), [])
        self.assertEqual(kwin._parse_windows("not json"), [])
        parsed = kwin._parse_windows('[{"pid": 1}]')
        self.assertEqual(parsed, [])


def _window(**overrides: object) -> dict[str, object]:
    """A KWin window record shaped like ``kwin._parse_windows`` output."""
    base: dict[str, object] = {
        "pid": 100,
        "id": "{w1}",
        "app": "app",
        "resourceName": "",
        "caption": "Rojo - Creator Store - Brave",
        "kind": "normal",
        "active": False,
        "minimized": False,
        "fullScreen": False,
        "keepAbove": False,
        "closeable": True,
        "moveable": True,
        "resizeable": True,
        "maximizable": True,
        "maximizeMode": "0",
        "output": "out",
        "desktops": ["1"],
        "frame": [0, 0, 960, 1026],
        "client": [0, 28, 960, 998],
        "buffer": [-10, -10, 980, 1046],
    }
    base.update(overrides)
    return base


class ToplevelMatchTests(unittest.TestCase):
    """Matching rules are fail-closed: a wrong coordinate clicks something else."""

    def test_client_rectangle_wins_over_buffer(self) -> None:
        window = _window()
        rect = (0, 0, 960, 998)
        matched, reason, anchor = atspi._match_toplevel(frozenset({100}), "Rojo - Creator Store - Brave", rect, [window])
        self.assertEqual(reason, "")
        self.assertEqual(matched["id"], "{w1}")
        self.assertEqual(anchor, (0, 28))

    def test_buffer_rectangle_is_used_for_a_client_side_decorated_window(self) -> None:
        window = _window()
        matched, reason, anchor = atspi._match_toplevel(
            frozenset({100}), "Rojo - Creator Store - Brave", (-10, -10, 980, 1046), [window]
        )
        self.assertEqual(reason, "")
        self.assertEqual(anchor, (-10, -10))

    def test_a_size_mismatch_is_no_kwin_window(self) -> None:
        _matched, reason, _anchor = atspi._match_toplevel(frozenset({100}), "x", (0, 0, 100, 100), [_window()])
        self.assertEqual(reason, "no-kwin-window")

    def test_two_candidate_windows_are_ambiguous(self) -> None:
        windows = [_window(), _window(id="{w2}", pid=101)]
        _matched, reason, _anchor = atspi._match_toplevel(
            frozenset({100, 101}), "Rojo - Creator Store - Brave", (0, 0, 960, 998), windows
        )
        self.assertEqual(reason, "ambiguous")

    def test_the_caption_check_applies_only_when_both_sides_are_non_empty(self) -> None:
        self.assertTrue(atspi._caption_consistent("Open File — KWrite", "Open File"))
        self.assertTrue(atspi._caption_consistent("file.txt  — KWrite", "file.txt — KWrite"))
        self.assertTrue(atspi._caption_consistent("anything", ""))
        self.assertFalse(atspi._caption_consistent("Document 2 — KWrite", "Document"))

    def test_special_windows_are_not_eligible(self) -> None:
        for kind in ("desktop", "dock", "notification"):
            with self.subTest(kind=kind):
                self.assertFalse(atspi._eligible(_window(kind=kind)))

    def test_finalize_translates_only_with_a_proven_offset(self) -> None:
        element = atspi.Element(
            role="push button", name="Go", description="", states=[], actions=[], text="",
            value=None, value_max=None, children_count=0, depth=2, has_extents=True,
            x=10, y=20, width=30, height=40,
        )
        translated = atspi._finalize(element, atspi._Mapping(_window(), "", offset=(5, 6)))
        self.assertTrue(translated.mapped)
        self.assertEqual((translated.x, translated.y), (15, 26))
        self.assertEqual(translated.window_id, "{w1}")

    def test_finalize_reports_the_reason_instead_of_a_rectangle(self) -> None:
        element = atspi.Element(
            role="frame", name="win", description="", states=[], actions=[], text="",
            value=None, value_max=None, children_count=0, depth=1, has_extents=True,
            x=0, y=0, width=10, height=10,
        )
        blocked = atspi._finalize(element, atspi._Mapping(None, "no-kwin-window"))
        self.assertFalse(blocked.mapped)
        self.assertEqual(blocked.unavailable, "no-kwin-window")
        self.assertIsNone(blocked.as_dict()["rect"])

    def test_element_without_extents_wins_over_mapping_failure(self) -> None:
        element = atspi.Element(
            role="label", name="x", description="", states=[], actions=[], text="",
            value=None, value_max=None, children_count=0, depth=3, has_extents=False,
        )
        blocked = atspi._finalize(element, atspi._Mapping(None, "no-kwin-window"))
        self.assertEqual(blocked.unavailable, "no-extents")


class WindowPidsTests(unittest.TestCase):
    """The flatpak alias is what makes a sandboxed app's tree clickable."""

    def setUp(self) -> None:
        self._original = (flatpak.cgroup_scope, flatpak.comm_of, flatpak.app_id_for_pid, flatpak.scope_unit)
        self.addCleanup(self._restore)

    def _restore(self) -> None:
        flatpak.cgroup_scope, flatpak.comm_of, flatpak.app_id_for_pid, flatpak.scope_unit = self._original

    def test_a_pid_kwin_knows_is_returned_as_is(self) -> None:
        flatpak.cgroup_scope = lambda pid: None  # type: ignore[assignment]
        flatpak.comm_of = lambda pid: "brave"  # type: ignore[assignment]
        self.assertEqual(atspi._window_pids(2183, [_window(pid=2183)]), frozenset({2183}))

    def test_the_proxy_pid_aliases_to_its_own_instance_scope(self) -> None:
        scope = "/app.slice/app-flatpak-com.brave.Browser-441856390.scope"
        other = "/app.slice/app-flatpak-com.brave.Browser-2286476163.scope"
        owners = {2179: scope, 2183: scope, 2211: other}
        flatpak.cgroup_scope = lambda pid: owners.get(int(pid))  # type: ignore[assignment]
        flatpak.comm_of = lambda pid: "xdg-dbus-proxy" if int(pid) == 2179 else "brave"  # type: ignore[assignment]
        flatpak.scope_unit = lambda value: value.rsplit("/", 1)[-1] if value else None  # type: ignore[assignment]
        windows = [_window(pid=2183), _window(pid=2211)]
        self.assertEqual(atspi._window_pids(2179, windows), frozenset({2179, 2183}))

    def test_a_non_proxy_pid_falls_back_to_the_app_id_table(self) -> None:
        flatpak.cgroup_scope = lambda pid: None  # type: ignore[assignment]
        flatpak.comm_of = lambda pid: "brave"  # type: ignore[assignment]
        flatpak.app_id_for_pid = lambda pid: "com.brave.Browser" if int(pid) in (2179, 2183) else None  # type: ignore[assignment]
        flatpak.scope_unit = lambda value: None  # type: ignore[assignment]
        self.assertEqual(atspi._window_pids(2179, [_window(pid=2183)]), frozenset({2179, 2183}))


class ScreenshotMappingTests(unittest.TestCase):
    """A frame's origin has to be proven, not assumed."""

    def test_window_origin_matches_frame_client_or_buffer(self) -> None:
        window = {"frame": [0, 0, 960, 1026], "client": [0, 28, 960, 998], "buffer": [-10, -10, 980, 1046]}
        self.assertEqual(shot._window_origin(window, 960, 1026, 1.0), ([0, 0], ""))
        self.assertEqual(shot._window_origin(window, 960, 998, 1.0), ([0, 28], ""))
        self.assertEqual(shot._window_origin(window, 980, 1046, 1.0), ([-10, -10], ""))
        origin, reason = shot._window_origin(window, 500, 500, 1.0)
        self.assertEqual(origin, [0, 0])
        self.assertIn("matches neither", reason)

    def test_every_raw_format_kwin_sends_is_mapped(self) -> None:
        # 17/18 (RGBA8888, premultiplied) come from KWin's software renderer.
        for image_format in (4, 5, 6, 16, 17, 18):
            self.assertIn(image_format, shot.RAW_FORMATS)

    def test_premultiplied_rgba8888_frames_decode_to_straight_alpha(self) -> None:
        data = bytes([100, 50, 25, 255, 50, 25, 0, 128])
        frame = {"format": 18, "width": 2, "height": 1, "stride": 8, "data": data}
        image = shot._image_from_raw(frame)
        self.assertEqual(image.mode, "RGBA")
        self.assertEqual(image.getpixel((0, 0)), (100, 50, 25, 255))
        red, green, _blue, alpha = image.getpixel((1, 0))
        self.assertEqual(alpha, 128)
        self.assertAlmostEqual(red, 100, delta=1)
        self.assertAlmostEqual(green, 50, delta=1)

    def test_straight_rgba8888_frames_keep_their_bytes(self) -> None:
        frame = {"format": 17, "width": 1, "height": 1, "stride": 4, "data": bytes([1, 2, 3, 4])}
        self.assertEqual(shot._image_from_raw(frame).getpixel((0, 0)), (1, 2, 3, 4))

    def test_uniform_frames_are_detected(self) -> None:
        from PIL import Image

        blank = Image.new("RGB", (8, 8), (0, 0, 0))
        self.assertEqual(shot._uniform_colour(blank), (0, 0, 0))
        varied = Image.new("RGB", (8, 8), (0, 0, 0))
        varied.putpixel((0, 0), (255, 255, 255))
        self.assertIsNone(shot._uniform_colour(varied))


class RpcTests(unittest.TestCase):
    """The frame contract the TypeScript client parses."""

    def test_frames_round_trip(self) -> None:
        import json

        self.assertEqual(json.loads(rpc.encode(rpc.ok(3, {"a": 1}))), {"id": 3, "ok": True, "result": {"a": 1}})
        failure = json.loads(rpc.encode(rpc.failure(4, rpc.BridgeError("no window", "NO_SUCH_WINDOW", {"app": "x"}))))
        self.assertEqual(failure["error"]["code"], "NO_SUCH_WINDOW")
        self.assertEqual(failure["error"]["detail"], {"app": "x"})

    def test_unexpected_errors_keep_their_class_name_as_the_code(self) -> None:
        frame = rpc.failure(5, ValueError("bad value"))
        self.assertEqual(frame["error"]["code"], "ValueError")
        self.assertEqual(frame["error"]["message"], "bad value")


class EnvironmentTests(unittest.TestCase):
    """Assumptions the modules make about the host are stated, not hidden."""

    def test_proc_is_where_flatpak_scopes_are_read_from(self) -> None:
        self.assertEqual(str(flatpak.PROC), "/proc")

    def test_screenshot_directory_can_be_redirected(self) -> None:
        previous = os.environ.get("DSH_CU_SCREENSHOT_DIR")
        os.environ["DSH_CU_SCREENSHOT_DIR"] = "/tmp/dsh-cu-test-shots"
        self.addCleanup(lambda: os.environ.pop("DSH_CU_SCREENSHOT_DIR", None) if previous is None else os.environ.update({"DSH_CU_SCREENSHOT_DIR": previous}))
        self.assertEqual(shot._screenshot_dir(), Path("/tmp/dsh-cu-test-shots"))


class WritabilityTests(unittest.TestCase):
    """A read-only filesystem is the condition that breaks Spectacle silently."""

    def test_a_read_only_directory_is_reported_unwritable(self) -> None:
        self.assertFalse(session.writable(Path("/proc/self/definitely-not-writable")))

    def test_a_temporary_directory_is_writable_and_left_clean(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as scratch:
            target = Path(scratch) / "fresh" / "nested"
            self.assertTrue(session.writable(target))
            self.assertTrue(target.is_dir())
            # The probe file must not be left behind.
            self.assertEqual(list(target.iterdir()), [])

    def test_describe_names_the_sandbox_and_the_lock_state(self) -> None:
        described = session.describe()
        for key in ("locked", "sandboxed", "configWritable", "stateDirWritable", "tmpDir"):
            self.assertIn(key, described)
        self.assertIsInstance(described["sandboxed"], bool)


class SpectacleEnvironmentTests(unittest.TestCase):
    """Spectacle refuses to capture when it cannot write spectaclerc."""

    def test_ambient_xdg_is_used_when_it_is_writable(self) -> None:
        self.assertEqual(shot._spectacle_env_for(True, Path("/tmp/state"), Path("/tmp")), {})

    def test_private_xdg_directories_are_used_when_ambient_is_read_only(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as scratch:
            state = Path(scratch) / "state"
            overrides = shot._spectacle_env_for(False, state, Path("/tmp"))
            self.assertEqual(overrides["XDG_CONFIG_HOME"], str(state / "spectacle" / "config"))
            self.assertEqual(overrides["XDG_CACHE_HOME"], str(state / "spectacle" / "cache"))
            self.assertEqual(overrides["XDG_DATA_HOME"], str(state / "spectacle" / "data"))
            self.assertTrue(Path(overrides["XDG_CONFIG_HOME"]).is_dir())

    def test_the_temporary_directory_is_the_last_resort(self) -> None:
        # A state directory that cannot be created (inside the read-only tree)
        # must not stop Spectacle from getting a writable configuration.
        overrides = shot._spectacle_env_for(False, Path("/proc/self/no-state"), Path("/tmp"))
        self.assertTrue(overrides["XDG_CONFIG_HOME"].startswith("/tmp/dsh-cu-spectacle/"))
        self.assertTrue(Path(overrides["XDG_CONFIG_HOME"]).is_dir())

    def test_an_unwritable_explicit_destination_fails_loudly(self) -> None:
        with self.assertRaises(rpc.BridgeError) as ctx:
            shot._target_path("/proc/self/nope/shot.png", "workspace")
        self.assertEqual(ctx.exception.code, "SCREENSHOT_WRITE_FAILED")

    def test_the_default_destination_falls_back_to_tmp_when_the_state_dir_is_read_only(self) -> None:
        previous = os.environ.get("DSH_CU_SCREENSHOT_DIR")
        os.environ["DSH_CU_SCREENSHOT_DIR"] = "/proc/self/read-only/shots"
        self.addCleanup(lambda: os.environ.pop("DSH_CU_SCREENSHOT_DIR", None) if previous is None else os.environ.update({"DSH_CU_SCREENSHOT_DIR": previous}))
        path = shot._target_path(None, "workspace")
        self.assertTrue(path.parent.name == "dsh-cu-screenshots", str(path))


class ScreenshotFormatTests(unittest.TestCase):
    def test_the_default_capture_is_a_jpeg(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as scratch:
            os.environ["DSH_CU_SCREENSHOT_DIR"] = scratch
            self.addCleanup(os.environ.pop, "DSH_CU_SCREENSHOT_DIR", None)
            self.assertEqual(shot._target_path(None, "workspace").suffix, ".jpg")
            self.assertEqual(shot._target_path(None, "workspace", "png").suffix, ".png")

    def test_an_unknown_format_is_refused(self) -> None:
        with self.assertRaises(rpc.BridgeError) as ctx:
            shot._target_path(None, "workspace", "bmp")
        self.assertEqual(ctx.exception.code, "BAD_ARGUMENT")

    def test_an_explicit_file_keeps_its_own_extension(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as scratch:
            self.assertEqual(shot._target_path(f"{scratch}/a.png", "workspace").suffix, ".png")

    def test_a_directory_destination_gets_the_requested_format(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as scratch:
            self.assertEqual(shot._target_path(scratch, "area", "png").suffix, ".png")
            self.assertEqual(shot._target_path(scratch, "area").suffix, ".jpg")

    def test_the_saved_bytes_match_the_extension(self) -> None:
        import tempfile

        from PIL import Image

        image = Image.new("RGB", (16, 16), (10, 20, 30))
        image.putpixel((3, 3), (200, 100, 50))
        with tempfile.TemporaryDirectory() as scratch:
            for name, magic in (("a.jpg", b"\xff\xd8"), ("b.png", b"\x89PNG")):
                shot._save(image, Path(scratch) / name)
                self.assertEqual((Path(scratch) / name).read_bytes()[: len(magic)], magic)


class InlineScreenshotTests(unittest.TestCase):
    """A remote bridge returns the frame bytes; the DSH host writes the local copy."""

    def test_inline_data_is_base64_with_the_media_type(self) -> None:
        import base64
        import tempfile

        with tempfile.TemporaryDirectory() as scratch:
            path = Path(scratch) / "frame.jpg"
            path.write_bytes(b"\xff\xd8remote-jpeg")
            original = {"path": str(path), "backend": "screenshot2"}
            enriched = shot.inline_image(original)
            self.assertEqual(enriched["inlineData"], base64.b64encode(path.read_bytes()).decode("ascii"))
            self.assertEqual(enriched["mediaType"], "image/jpeg")
            self.assertEqual(enriched["backend"], "screenshot2")
            self.assertNotIn("inlineData", original, "the caller's result must not be mutated")

    def test_media_type_follows_the_saved_file(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as scratch:
            for suffix, media_type in ((".jpeg", "image/jpeg"), (".png", "image/png")):
                path = Path(scratch) / f"frame{suffix}"
                path.write_bytes(b"bytes")
                self.assertEqual(shot.inline_image({"path": str(path)})["mediaType"], media_type)

    def test_a_missing_file_is_a_routable_failure(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as scratch:
            with self.assertRaises(rpc.BridgeError) as ctx:
                shot.inline_image({"path": f"{scratch}/gone.png"})
            self.assertEqual(ctx.exception.code, "SCREENSHOT_READ_FAILED")

    def test_the_screenshot_op_inlines_when_asked(self) -> None:
        import base64
        import tempfile

        from dsh_cu_bridge import __main__ as bridge

        with tempfile.TemporaryDirectory() as scratch:
            path = Path(scratch) / "frame.png"
            path.write_bytes(b"\x89PNGremote")
            original = shot.capture_workspace
            shot.capture_workspace = lambda **_: {"path": str(path), "backend": "screenshot2"}  # type: ignore[assignment]
            self.addCleanup(setattr, shot, "capture_workspace", original)
            frame = bridge.dispatch({"id": 1, "op": "screenshot", "args": {"target": "workspace", "inline": True}})
            self.assertTrue(frame["ok"], frame)
            self.assertEqual(frame["result"]["inlineData"], base64.b64encode(path.read_bytes()).decode("ascii"))
            self.assertEqual(frame["result"]["mediaType"], "image/png")


if __name__ == "__main__":
    unittest.main()


class LeaseTests(unittest.TestCase):
    """A held key is a loan: it comes back on a deadline, whatever the caller does."""

    def setUp(self) -> None:
        self.now = 100.0
        self.released: list[tuple[str, int]] = []
        self.book = leases.Leases(
            lambda kind, code: self.released.append((kind, code)),
            clock=lambda: self.now,
            default_s=1.0,
            max_s=5.0,
        )

    def test_a_key_held_past_its_lease_is_released_by_the_reaper(self) -> None:
        self.book.grant("key", 32)
        self.now += 1.01
        self.book.reap()
        self.assertEqual(self.released, [("key", 32)])

    def test_a_key_inside_its_lease_is_left_alone(self) -> None:
        self.book.grant("key", 32)
        self.now += 0.5
        self.book.reap()
        self.assertEqual(self.released, [])

    def test_an_explicit_lease_overrides_the_default(self) -> None:
        self.book.grant("key", 32, 3.0)
        self.now += 2.0
        self.book.reap()
        self.assertEqual(self.released, [])

    def test_a_lease_is_capped_so_no_key_can_be_held_for_long(self) -> None:
        deadline = self.book.grant("key", 32, 999.0)
        self.assertEqual(deadline, 105.0)

    def test_a_non_positive_lease_is_refused(self) -> None:
        with self.assertRaises(rpc.BridgeError):
            self.book.grant("key", 32, 0)

    def test_regranting_extends_the_deadline_instead_of_stacking(self) -> None:
        self.book.grant("key", 32)
        self.now += 0.9
        self.book.grant("key", 32)
        self.now += 0.9
        self.book.reap()
        self.assertEqual(self.released, [])

    def test_dropping_a_held_key_reports_held_and_disarms_the_reaper(self) -> None:
        self.book.grant("key", 32)
        self.assertEqual(self.book.drop("key", 32), "held")
        self.now += 10
        self.book.reap()
        self.assertEqual(self.released, [])

    def test_dropping_after_expiry_says_the_lease_already_released_it(self) -> None:
        self.book.grant("key", 32)
        self.now += 2
        self.book.reap()
        self.assertEqual(self.book.drop("key", 32), "expired")

    def test_dropping_a_key_never_held_says_so(self) -> None:
        self.assertEqual(self.book.drop("key", 32), "unheld")

    def test_release_all_returns_every_held_key_and_empties_the_book(self) -> None:
        self.book.grant("key", 32)
        self.book.grant("button", 272)
        released = self.book.release_all()
        self.assertCountEqual(released, [("key", 32), ("button", 272)])
        self.assertCountEqual(self.released, [("key", 32), ("button", 272)])
        self.assertEqual(self.book.held(), [])

    def test_a_failing_release_still_forgets_the_key(self) -> None:
        def boom(kind: str, code: int) -> None:
            raise RuntimeError("compositor went away")

        book = leases.Leases(boom, clock=lambda: self.now)
        book.grant("key", 32)
        self.now += 2
        book.reap()
        self.assertEqual(book.held(), [])

    def test_next_deadline_is_the_earliest_outstanding_one(self) -> None:
        self.assertIsNone(self.book.next_deadline())
        self.book.grant("key", 32, 3.0)
        self.book.grant("key", 30, 1.0)
        self.assertEqual(self.book.next_deadline(), 101.0)


class KwinScriptSerializationTests(unittest.TestCase):
    """Two threads must never be inside the shared D-Bus reply sink at once."""

    def test_concurrent_scripts_run_one_at_a_time(self) -> None:
        import threading

        inside = 0
        overlap = []

        def fake(js: str, timeout: float) -> str:
            nonlocal inside
            inside += 1
            overlap.append(inside)
            time.sleep(0.02)
            inside -= 1
            return "x"

        original = kwin._run_kwin_script
        kwin._run_kwin_script = fake
        try:
            threads = [threading.Thread(target=kwin.run_kwin_script, args=("", 1.0)) for _ in range(4)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
        finally:
            kwin._run_kwin_script = original
        self.assertEqual(max(overlap), 1)


class FocusGuardTests(unittest.TestCase):
    """A key held into one window must not follow focus into another."""

    def setUp(self) -> None:
        self.now = 0.0
        self.focus = "game"
        self.released: list[tuple[str, int]] = []
        self.book = leases.Leases(
            lambda kind, code: self.released.append((kind, code)),
            clock=lambda: self.now,
            guard=lambda: self.focus,
        )

    def test_a_focus_change_releases_everything_held(self) -> None:
        self.book.grant("key", 32)
        self.focus = "terminal"
        self.book.reap()
        self.assertEqual(self.released, [("key", 32)])

    def test_unchanged_focus_leaves_holds_alone(self) -> None:
        self.book.grant("key", 32)
        self.book.reap()
        self.assertEqual(self.released, [])

    def test_a_released_hold_is_reported_expired_on_up(self) -> None:
        self.book.grant("key", 32)
        self.focus = "terminal"
        self.book.reap()
        self.assertEqual(self.book.drop("key", 32), "expired")

    def test_the_window_is_remembered_from_the_first_hold_not_the_latest(self) -> None:
        self.book.grant("key", 32)
        self.book.grant("key", 30)
        self.focus = "terminal"
        self.book.reap()
        self.assertCountEqual(self.released, [("key", 32), ("key", 30)])

    def test_a_guard_that_fails_never_releases_early(self) -> None:
        def broken() -> str:
            raise RuntimeError("kwin busy")

        book = leases.Leases(lambda kind, code: self.released.append((kind, code)), clock=lambda: self.now, guard=broken)
        book.grant("key", 32)
        book.reap()
        self.assertEqual(self.released, [])

    def test_a_new_hold_after_everything_was_dropped_starts_a_fresh_window(self) -> None:
        self.book.grant("key", 32)
        self.book.drop("key", 32)
        self.focus = "terminal"
        self.book.grant("key", 32)
        self.book.reap()
        self.assertEqual(self.released, [])


class _FakeClient:
    """Records what would reach the compositor, in order."""

    _disconnected = False

    def __init__(self) -> None:
        self.events: list[tuple[str, int, int]] = []

    def keyboard_key(self, code: int, state: int) -> None:
        self.events.append(("key", code, state))

    def pointer_button(self, code: int, state: int) -> None:
        self.events.append(("button", code, state))


class InputLeaseTests(unittest.TestCase):
    """The gestures that hold input must always hand it back."""

    D, SHIFT = 32, 42

    def setUp(self) -> None:
        self.fake = _FakeClient()
        self.saved = (eis._client, eis.LEASES)
        eis._client = self.fake  # type: ignore[assignment]
        self.now = 0.0
        eis.LEASES = leases.Leases(eis._release_held, clock=lambda: self.now)
        self.input = eis.Input(self.fake)  # type: ignore[arg-type]

    def tearDown(self) -> None:
        eis._client, eis.LEASES = self.saved

    def test_a_timed_hold_presses_then_releases_without_a_second_call(self) -> None:
        self.input.hold_key([], self.D, 0.01)
        self.assertEqual(self.fake.events, [("key", self.D, 1), ("key", self.D, 0)])
        self.assertEqual(eis.LEASES.held(), [])

    def test_a_timed_hold_releases_even_when_interrupted(self) -> None:
        original = eis.time.sleep

        def interrupted(seconds: float) -> None:
            if seconds >= 0.5:
                raise KeyboardInterrupt
            original(seconds)

        eis.time.sleep = interrupted
        try:
            with self.assertRaises(KeyboardInterrupt):
                self.input.hold_key([], self.D, 0.5)
        finally:
            eis.time.sleep = original
        self.assertEqual(self.fake.events[-1], ("key", self.D, 0))

    def test_a_hold_without_wait_leaves_the_release_to_the_watchdog(self) -> None:
        self.input.hold_key([], self.D, 0.4, wait=False)
        self.assertEqual(self.fake.events, [("key", self.D, 1)])
        self.now += 0.5
        eis.LEASES.reap()
        self.assertEqual(self.fake.events[-1], ("key", self.D, 0))

    def test_a_key_down_nobody_releases_is_released_when_the_lease_ends(self) -> None:
        self.input.key_down([], self.D)
        self.now += 1.5
        eis.LEASES.reap()
        self.assertEqual(self.fake.events, [("key", self.D, 1), ("key", self.D, 0)])

    def test_the_modifiers_of_a_held_chord_are_leased_too(self) -> None:
        self.input.key_down([self.SHIFT], self.D)
        self.now += 1.5
        eis.LEASES.reap()
        released = {code for kind, code, state in self.fake.events if state == 0}
        self.assertEqual(released, {self.D, self.SHIFT})

    def test_key_up_after_the_lease_ran_out_reports_it(self) -> None:
        self.input.key_down([], self.D)
        self.now += 1.5
        eis.LEASES.reap()
        self.assertEqual(self.input.key_up([], self.D), "expired")

    def test_key_up_of_a_live_hold_reports_held_and_sends_one_release(self) -> None:
        self.input.key_down([], self.D)
        self.assertEqual(self.input.key_up([], self.D), "held")
        self.now += 5
        eis.LEASES.reap()
        self.assertEqual(self.fake.events, [("key", self.D, 1), ("key", self.D, 0)])

    def test_release_all_frees_keys_and_buttons(self) -> None:
        self.input.key_down([], self.D)
        eis.LEASES.grant("button", 272)
        self.input.release_all()
        released = {(kind, code) for kind, code, state in self.fake.events if state == 0}
        self.assertEqual(released, {("key", self.D), ("button", 272)})


class LookPlanTests(unittest.TestCase):
    """A camera turn is delivered as several small relative moves, never one jump."""

    def test_the_steps_add_up_to_exactly_the_requested_turn(self) -> None:
        steps = eis.plan_look(137, -59, max_step=20)
        self.assertEqual(sum(dx for dx, _ in steps), 137)
        self.assertEqual(sum(dy for _, dy in steps), -59)

    def test_no_step_exceeds_the_cap_on_either_axis(self) -> None:
        steps = eis.plan_look(200, 80, max_step=25)
        self.assertTrue(all(abs(dx) <= 25 and abs(dy) <= 25 for dx, dy in steps))

    def test_a_small_turn_is_a_single_step(self) -> None:
        self.assertEqual(eis.plan_look(5, -3, max_step=20), [(5, -3)])

    def test_a_zero_turn_has_no_steps(self) -> None:
        self.assertEqual(eis.plan_look(0, 0, max_step=20), [])

    def test_the_turn_is_spread_evenly_not_front_loaded(self) -> None:
        steps = eis.plan_look(100, 0, max_step=25)
        self.assertEqual([dx for dx, _ in steps], [25, 25, 25, 25])

    def test_a_non_positive_cap_is_refused(self) -> None:
        with self.assertRaises(rpc.BridgeError):
            eis.plan_look(10, 0, max_step=0)


class BatchTests(unittest.TestCase):
    """One request, many actions: the model's latency is paid once, not per action."""

    def setUp(self) -> None:
        from dsh_cu_bridge import __main__ as bridge

        self.bridge = bridge
        self.calls: list[tuple[str, dict]] = []
        self.saved = dict(bridge.OPS)

        def record(name: str):
            def handler(args: dict) -> dict:
                self.calls.append((name, args))
                if args.get("fail"):
                    raise rpc.BridgeError("nope", "BOOM")
                return {"name": name}

            return handler

        bridge.OPS["a"] = record("a")
        bridge.OPS["b"] = record("b")

    def tearDown(self) -> None:
        self.bridge.OPS.clear()
        self.bridge.OPS.update(self.saved)

    def run_batch(self, steps: list, **extra) -> dict:
        return self.bridge.dispatch({"id": 1, "op": "batch", "args": {"steps": steps, **extra}})

    def test_steps_run_in_order_and_report_each_result(self) -> None:
        frame = self.run_batch([{"op": "a"}, {"op": "b", "args": {"x": 1}}])
        self.assertTrue(frame["ok"])
        self.assertEqual([c[0] for c in self.calls], ["a", "b"])
        self.assertEqual([r["result"]["name"] for r in frame["result"]["results"]], ["a", "b"])

    def test_the_first_failure_stops_the_batch_and_says_where(self) -> None:
        frame = self.run_batch([{"op": "a"}, {"op": "b", "args": {"fail": True}}, {"op": "a"}])
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(frame["result"]["failedAt"], 1)
        self.assertEqual(frame["result"]["results"][1]["error"]["code"], "BOOM")

    def test_continue_on_error_runs_the_rest(self) -> None:
        frame = self.run_batch([{"op": "b", "args": {"fail": True}}, {"op": "a"}], continueOnError=True)
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(frame["result"]["failedAt"], 0)

    def test_a_batch_cannot_nest_or_shut_the_bridge_down(self) -> None:
        for forbidden in ("batch", "shutdown"):
            frame = self.run_batch([{"op": forbidden}])
            self.assertEqual(frame["result"]["results"][0]["error"]["code"], "BAD_ARGUMENT")

    def test_an_unknown_op_fails_that_step_not_the_bridge(self) -> None:
        frame = self.run_batch([{"op": "nope"}])
        self.assertEqual(frame["result"]["results"][0]["error"]["code"], "UNKNOWN_OP")

    def test_sleep_is_a_bridge_side_wait_with_a_cap(self) -> None:
        started = time.monotonic()
        self.assertTrue(self.bridge.dispatch({"id": 1, "op": "sleep", "args": {"ms": 30}})["ok"])
        self.assertGreaterEqual(time.monotonic() - started, 0.03)
        frame = self.bridge.dispatch({"id": 1, "op": "sleep", "args": {"ms": 999999}})
        self.assertEqual(frame["error"]["code"], "BAD_ARGUMENT")

    def test_an_empty_or_malformed_batch_is_refused(self) -> None:
        self.assertEqual(self.run_batch([])["error"]["code"], "BAD_ARGUMENT")
        self.assertEqual(self.run_batch(["a"])["error"]["code"], "BAD_ARGUMENT")


class WakeTests(unittest.TestCase):
    """The display wakes for desktop use, not for every bridge call."""

    def test_probes_do_not_wake(self) -> None:
        for name in ("status", "shutdown", "sleep", "window.list", "pointer.position", "clipboard", "a11y.tree"):
            self.assertFalse(wake.needs_wake(name), name)

    def test_desktop_use_wakes(self) -> None:
        for name in ("screenshot", "mouse", "keyboard", "window.control", "app.launch", "a11y.invoke", "batch"):
            self.assertTrue(wake.needs_wake(name), name)

    def test_command_prefers_qdbus6_and_falls_back_to_busctl(self) -> None:
        def only_qdbus(name):
            return "/usr/bin/qdbus6" if name == "qdbus6" else None

        def only_busctl(name):
            return "/usr/bin/busctl" if name == "busctl" else None

        self.assertEqual(
            wake.command(only_qdbus),
            ["qdbus6", "org.kde.Solid.PowerManagement", "/org/kde/Solid/PowerManagement", "wakeup"],
        )
        self.assertEqual(
            wake.command(only_busctl),
            ["busctl", "--user", "call", "org.kde.Solid.PowerManagement", "/org/kde/Solid/PowerManagement",
             "org.kde.Solid.PowerManagement", "wakeup"],
        )
        self.assertIsNone(wake.command(lambda name: None))

    def test_disabled_environment_skips_the_wake(self) -> None:
        calls: list[tuple] = []
        outcome = wake.ensure_awake(
            env={"DSH_CU_WAKE": "off"},
            which=lambda name: "/usr/bin/qdbus6",
            runner=lambda *args, **kwargs: calls.append(args),
        )
        self.assertEqual(outcome, "disabled")
        self.assertEqual(calls, [])

    def test_a_missing_tool_reports_unavailable(self) -> None:
        self.assertEqual(wake.ensure_awake(env={}, which=lambda name: None), "unavailable")

    def test_a_failed_wake_is_reported_not_raised(self) -> None:
        def runner(argv, **kwargs):
            self.assertIn("wakeup", argv)
            return type("Completed", (), {"returncode": 1})()

        self.assertEqual(
            wake.ensure_awake(env={}, which=lambda name: "/usr/bin/qdbus6", runner=runner),
            "failed",
        )

        def raising(argv, **kwargs):
            raise OSError("session bus is gone")

        self.assertEqual(
            wake.ensure_awake(env={}, which=lambda name: "/usr/bin/qdbus6", runner=raising),
            "failed",
        )

    def test_a_successful_wake_reports_awake(self) -> None:
        def runner(argv, **kwargs):
            return type("Completed", (), {"returncode": 0})()

        self.assertEqual(
            wake.ensure_awake(env={}, which=lambda name: "/usr/bin/qdbus6", runner=runner),
            "awake",
        )

    def test_dispatch_wakes_for_a_desktop_op_but_not_for_status(self) -> None:
        from unittest import mock

        from dsh_cu_bridge import __main__ as bridge

        with mock.patch.object(wake, "ensure_awake", return_value="awake") as ensure:
            bridge.OPS["_wake_test"] = lambda args: {"ok": True}
            try:
                frame = bridge.dispatch({"id": 1, "op": "_wake_test", "args": {}})
            finally:
                del bridge.OPS["_wake_test"]
            self.assertTrue(frame["ok"])
            self.assertEqual(ensure.call_count, 1)

        with mock.patch.object(wake, "ensure_awake", return_value="awake") as ensure:
            original = bridge.OPS["status"]
            bridge.OPS["status"] = lambda args: {}
            try:
                bridge.dispatch({"id": 1, "op": "status", "args": {}})
            finally:
                bridge.OPS["status"] = original
            ensure.assert_not_called()


class IdleScreenOffTests(unittest.TestCase):
    """A remote desktop powers its display off while idle, by default."""

    @staticmethod
    def _which(name):
        return f"/usr/bin/{name}"

    @staticmethod
    def _runner(calls, returncode=0):
        def run(argv, **kwargs):
            calls.append(list(argv))
            return type("Completed", (), {"returncode": returncode})()

        return run

    def test_defaults_enable_screen_off_for_every_power_profile(self) -> None:
        calls: list[list[str]] = []
        outcome = idle.ensure_idle_screen_off(
            env={"XDG_CURRENT_DESKTOP": "KDE"},
            which=self._which,
            runner=self._runner(calls),
        )
        self.assertEqual(outcome, "configured")
        self.assertEqual(
            calls[:-1],
            [
                [
                    "kwriteconfig6", "--file", "powerdevilrc", "--group", profile, "--group", "Display",
                    "--key", key, value,
                ]
                for profile in ("AC", "Battery", "LowBattery")
                for key, value in (("TurnOffDisplayWhenIdle", "true"), ("TurnOffDisplayIdleTimeoutSec", "600"))
            ],
        )
        self.assertEqual(
            calls[-1],
            [
                "qdbus6", "org.kde.Solid.PowerManagement", "/org/kde/Solid/PowerManagement",
                "reparseConfiguration",
            ],
        )

    def test_busctl_reloads_powerdevil_when_qdbus6_is_missing(self) -> None:
        calls: list[list[str]] = []

        def which(name):
            if name == "kwriteconfig6":
                return "/usr/bin/kwriteconfig6"
            return "/usr/bin/busctl" if name == "busctl" else None

        outcome = idle.ensure_idle_screen_off(
            env={"XDG_CURRENT_DESKTOP": "KDE"},
            which=which,
            runner=self._runner(calls),
        )
        self.assertEqual(outcome, "configured")
        self.assertEqual(
            calls[-1],
            [
                "busctl", "--user", "call", "org.kde.Solid.PowerManagement",
                "/org/kde/Solid/PowerManagement", "org.kde.Solid.PowerManagement",
                "reparseConfiguration",
            ],
        )

    def test_configured_timeout_is_used(self) -> None:
        calls: list[list[str]] = []
        outcome = idle.ensure_idle_screen_off(
            env={"XDG_CURRENT_DESKTOP": "KDE", "DSH_CU_SCREEN_OFF_SEC": "120"},
            which=self._which,
            runner=self._runner(calls),
        )
        self.assertEqual(outcome, "configured")
        self.assertIn(
            [
                "kwriteconfig6", "--file", "powerdevilrc", "--group", "AC", "--group", "Display",
                "--key", "TurnOffDisplayIdleTimeoutSec", "120",
            ],
            calls,
        )

    def test_an_invalid_timeout_falls_back_to_the_default(self) -> None:
        self.assertEqual(idle.timeout_seconds({"DSH_CU_SCREEN_OFF_SEC": "soon"}), 600)
        self.assertEqual(idle.timeout_seconds({"DSH_CU_SCREEN_OFF_SEC": "-5"}), 600)
        self.assertEqual(idle.timeout_seconds({"DSH_CU_SCREEN_OFF_SEC": "0"}), 600)

    def test_disabled_environment_leaves_the_desktop_alone(self) -> None:
        calls: list[list[str]] = []
        outcome = idle.ensure_idle_screen_off(
            env={"XDG_CURRENT_DESKTOP": "KDE", "DSH_CU_SCREEN_OFF": "off"},
            which=self._which,
            runner=self._runner(calls),
        )
        self.assertEqual(outcome, "disabled")
        self.assertEqual(calls, [])

    def test_a_missing_kwriteconfig6_reports_unavailable(self) -> None:
        calls: list[list[str]] = []
        outcome = idle.ensure_idle_screen_off(
            env={"XDG_CURRENT_DESKTOP": "KDE"},
            which=lambda name: None,
            runner=self._runner(calls),
        )
        self.assertEqual(outcome, "unavailable")
        self.assertEqual(calls, [])

    def test_a_failure_is_reported_not_raised(self) -> None:
        def raising(argv, **kwargs):
            raise OSError("session bus is gone")

        self.assertEqual(
            idle.ensure_idle_screen_off(
                env={"XDG_CURRENT_DESKTOP": "KDE"},
                which=self._which,
                runner=raising,
            ),
            "failed",
        )

    def test_the_serve_loop_sets_screen_off_before_reading_requests(self) -> None:
        from unittest import mock

        from dsh_cu_bridge import __main__ as bridge

        with mock.patch.object(idle, "ensure_idle_screen_off", return_value="configured") as ensure, \
                mock.patch.object(bridge.sys, "stdin", io.StringIO("")):
            bridge._serve_requests(io.StringIO())
        ensure.assert_called_once_with()


class StatusHostNameTests(unittest.TestCase):
    """The bridge reports the host it runs on, so a remote desktop names itself."""

    def test_self_report_names_the_desktop_host(self) -> None:
        self.assertEqual(status._self_report()["hostname"], socket.gethostname())


class ScreenshotFallbackAndHintTests(unittest.TestCase):
    """Stale ScreenShot2 probes fall back to Spectacle, and errors give next steps."""

    def test_auto_falls_back_to_spectacle_when_capture_raw_is_not_authorized(self) -> None:
        import tempfile
        from unittest import mock

        from PIL import Image

        with tempfile.TemporaryDirectory() as scratch:
            def fake_spectacle(mode, output, include_cursor=False, extra=()):
                Image.new("RGB", (64, 48), (10, 20, 30)).save(output, "PNG")
                return output

            with (
                mock.patch.object(shot, "_workspace_geometry", return_value={"virtual": [0, 0, 64, 48]}),
                mock.patch.object(shot, "screenshot2_status", return_value=(True, "ok")),
                mock.patch.object(
                    shot,
                    "_capture_raw",
                    side_effect=rpc.BridgeError("KWin refused (NoAuthorized)", "SCREENSHOT_NOT_AUTHORIZED"),
                ),
                mock.patch.object(shot, "_capture_spectacle", side_effect=fake_spectacle) as cap,
            ):
                result = shot.capture_workspace(save_to=f"{scratch}/ws.png", backend="auto", image_format="png")
            self.assertEqual(result["backend"], "spectacle")
            cap.assert_called_once()

    def test_explicit_screenshot2_does_not_fall_back_on_not_authorized(self) -> None:
        import tempfile
        from unittest import mock

        with tempfile.TemporaryDirectory() as scratch:
            with (
                mock.patch.object(shot, "_workspace_geometry", return_value={"virtual": [0, 0, 64, 48]}),
                mock.patch.object(shot, "screenshot2_status", return_value=(True, "ok")),
                mock.patch.object(
                    shot,
                    "_capture_raw",
                    side_effect=rpc.BridgeError("KWin refused (NoAuthorized)", "SCREENSHOT_NOT_AUTHORIZED"),
                ),
                mock.patch.object(shot, "_capture_spectacle") as cap,
            ):
                with self.assertRaises(rpc.BridgeError) as ctx:
                    shot.capture_workspace(save_to=f"{scratch}/ws.png", backend="screenshot2", image_format="png")
            self.assertEqual(ctx.exception.code, "SCREENSHOT_NOT_AUTHORIZED")
            cap.assert_not_called()

    def test_spectacle_qt_platform_error_adds_display_hint(self) -> None:
        import subprocess
        import tempfile
        from unittest import mock

        with tempfile.TemporaryDirectory() as scratch:
            out = Path(scratch) / "shot.png"
            failed = subprocess.CompletedProcess(
                args=["spectacle"],
                returncode=-6,
                stdout="",
                stderr='qt.qpa.plugin: Could not load the Qt platform plugin "wayland" in "" even though it was found.',
            )
            with (
                mock.patch.object(shot, "_spectacle_binary", return_value="spectacle"),
                mock.patch.object(shot, "spectacle_env", return_value={}),
                mock.patch.object(subprocess, "run", return_value=failed),
            ):
                with self.assertRaises(rpc.BridgeError) as ctx:
                    shot._capture_spectacle("-f", out)
            self.assertIn("WAYLAND_DISPLAY", str(ctx.exception))
            self.assertIn("screenshot2", str(ctx.exception))

    def test_qt_plugin_list_is_compressed_in_spectacle_error(self) -> None:
        noisy = (
            'qt.qpa.plugin: Could not load the Qt platform plugin "wayland" in "" even though it was found. '
            "Available platform plugins are: eglfs, linuxfb, minimal, minimalegl, offscreen, vnc, wayland-egl, wayland, xcb."
        )
        compressed = shot._compress_qt_detail(noisy)
        self.assertNotIn("eglfs", compressed)
        self.assertIn("Qt platform plugin", compressed)

    def test_authorize_hint_omits_spectacle_when_unavailable(self) -> None:
        hint = shot.authorize_hint(spectacle_ok=False)
        self.assertNotIn("keep using the Spectacle backend", hint)
        self.assertIn("authorize-screenshot.sh", hint)
        self.assertIn("keep using the Spectacle backend", shot.authorize_hint(spectacle_ok=True))


class RequireWindowHintTests(unittest.TestCase):
    """A stale windowId error names the windows currently open."""

    def test_require_window_lists_open_windows_on_miss(self) -> None:
        from unittest import mock

        from dsh_cu_bridge import kwin

        open_windows = [
            {"id": "{1111}", "app": "konsole", "caption": "Shell"},
            {"id": "{2222}", "app": "firefox", "caption": "Docs"},
        ]
        with (
            mock.patch.object(kwin, "find_window", return_value=None),
            mock.patch.object(kwin, "windows", return_value=open_windows),
        ):
            with self.assertRaises(rpc.BridgeError) as ctx:
                kwin.require_window(window_id="{dead}")
        self.assertEqual(ctx.exception.code, "NO_SUCH_WINDOW")
        message = str(ctx.exception)
        self.assertIn("{1111}", message)
        self.assertIn("konsole", message)
        self.assertIn("{2222}", message)
        self.assertIn("firefox", message)


class AwaitWindowBudgetTests(unittest.TestCase):
    """Window waits are capped under the RPC timeout so callers get WINDOW_TIMEOUT."""

    def test_await_window_caps_huge_timeout_below_rpc_limit(self) -> None:
        from unittest import mock

        from dsh_cu_bridge import __main__ as bridge

        seen: list[float] = []

        def fake_poll(probe, pred, budget_s):
            seen.append(budget_s)
            return [], budget_s

        with mock.patch.object(wait, "poll_until", side_effect=fake_poll):
            with self.assertRaises(rpc.BridgeError) as ctx:
                bridge._await_window("MissingApp", "", 999_000)
        self.assertEqual(ctx.exception.code, "WINDOW_TIMEOUT")
        self.assertEqual(seen, [bridge.MAX_WAIT_MS / 1000.0])
        self.assertIn("capped", str(ctx.exception))


class WaylandEnvAndWindowHintTests(unittest.TestCase):
    """Detect Wayland sockets for Spectacle, keep error starts intact, and explain empty filtered lists."""

    def test_wayland_env_detects_socket_when_env_is_missing(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as scratch:
            sock = Path(scratch) / "wayland-0"
            sock.touch()
            overrides = shot.wayland_env(env={}, runtime_dir=Path(scratch))
            self.assertEqual(overrides["XDG_RUNTIME_DIR"], scratch)
            self.assertEqual(overrides["WAYLAND_DISPLAY"], "wayland-0")
            self.assertEqual(overrides["QT_QPA_PLATFORM"], "wayland")

    def test_wayland_env_preserves_existing_display_vars(self) -> None:
        overrides = shot.wayland_env(
            env={"XDG_RUNTIME_DIR": "/run/user/42", "WAYLAND_DISPLAY": "wayland-7", "QT_QPA_PLATFORM": "xcb"}
        )
        self.assertEqual(overrides, {})

    def test_spectacle_error_keeps_start_instead_of_chopping_front(self) -> None:
        import subprocess
        import tempfile
        from unittest import mock

        with tempfile.TemporaryDirectory() as scratch:
            out = Path(scratch) / "shot.png"
            prefix = "qt.qpa.plugin: Could not load the Qt platform plugin \"wayland\" in \"\" even though it was found."
            failed = subprocess.CompletedProcess(
                args=["spectacle"],
                returncode=-6,
                stdout="",
                stderr=f"{prefix} " + ("x" * 400),
            )
            with (
                mock.patch.object(shot, "_spectacle_binary", return_value="spectacle"),
                mock.patch.object(shot, "spectacle_env", return_value={}),
                mock.patch.object(shot, "wayland_env", return_value={}),
                mock.patch.object(subprocess, "run", return_value=failed),
            ):
                with self.assertRaises(rpc.BridgeError) as ctx:
                    shot._capture_spectacle("-f", out)
            self.assertIn("Could not load the Qt platform plugin", str(ctx.exception))

    def test_window_list_hints_when_all_windows_were_filtered_out(self) -> None:
        from unittest import mock

        from dsh_cu_bridge import __main__ as bridge

        special_only = [
            _window(id="{dock1}", kind="dock", app="plasmashell", caption="Plasma"),
            _window(id="{desk1}", kind="desktop", app="plasmashell", caption="Desktop"),
        ]
        with (
            mock.patch.object(kwin, "windows", return_value=special_only),
            mock.patch.object(kwin, "outputs", return_value={"virtual": [0, 0, 1920, 1080], "screens": []}),
        ):
            result = bridge.op_window_list({})
        self.assertEqual(result["count"], 0)
        self.assertEqual(result["totalWindows"], 2)
        self.assertIn("hint", result)
        self.assertIn("includeSpecial", result["hint"])
