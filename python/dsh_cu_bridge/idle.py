"""Power the display off when nobody is using the desktop.

A computer that is driven through the remote bridge should not leave its
display lit between operations. Some KDE sessions arrive with PowerDevil's
screen-off action disabled, so the bridge enables it for the standard power
profiles when it starts serving; the wake module lights the display again for
the next operation.

This is a default, not a requirement: DSH_CU_SCREEN_OFF=off leaves the
desktop's power settings alone, and DSH_CU_SCREEN_OFF_SEC changes the idle
timeout (default 10 minutes). Desktops that lack kwriteconfig6 or a running
PowerDevil are left untouched.
"""

from __future__ import annotations

import os
import shutil
import subprocess
from collections.abc import Callable, Mapping
from typing import Any

from . import wake

#: The PowerDevil profiles that describe every way the computer can be powered.
IDLE_PROFILES = ("AC", "Battery", "LowBattery")

#: How long the desktop waits for input before turning its display off.
DEFAULT_TIMEOUT_SEC = 600

#: One hung config or D-Bus call must not stall the bridge's first request.
SETUP_TIMEOUT_S = 2.0


def enabled(env: Mapping[str, str] | None = None) -> bool:
    """Whether the bridge manages screen-off; DSH_CU_SCREEN_OFF=off skips it."""
    source = os.environ if env is None else env
    return source.get("DSH_CU_SCREEN_OFF", "").strip().lower() not in ("0", "off", "false", "no")


def timeout_seconds(env: Mapping[str, str] | None = None) -> int:
    """The configured idle timeout, falling back to the 10-minute default."""
    source = os.environ if env is None else env
    raw = source.get("DSH_CU_SCREEN_OFF_SEC", "").strip()
    if not raw:
        return DEFAULT_TIMEOUT_SEC
    try:
        seconds = int(raw)
    except ValueError:
        return DEFAULT_TIMEOUT_SEC
    return seconds if seconds > 0 else DEFAULT_TIMEOUT_SEC


def _run(argv: list[str], runner: Callable[..., Any], timeout: float) -> bool:
    """Run one best-effort command and report whether it succeeded."""
    try:
        completed = runner(
            argv,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return getattr(completed, "returncode", 1) == 0


def ensure_idle_screen_off(
    *,
    env: Mapping[str, str] | None = None,
    which: Callable[[str], str | None] = shutil.which,
    runner: Callable[..., Any] = subprocess.run,
    timeout: float = SETUP_TIMEOUT_S,
) -> str:
    """Enable KDE's screen-off when idle; return a diagnostic, never raise.

    The result is ``disabled``, ``unavailable``, ``failed`` or ``configured``,
    and callers ignore it.
    """
    if not enabled(env):
        return "disabled"
    if which("kwriteconfig6") is None:
        return "unavailable"
    seconds = timeout_seconds(env)
    for profile in IDLE_PROFILES:
        for key, value in (
            ("TurnOffDisplayWhenIdle", "true"),
            ("TurnOffDisplayIdleTimeoutSec", str(seconds)),
        ):
            argv = [
                "kwriteconfig6", "--file", "powerdevilrc",
                "--group", profile, "--group", "Display", "--key", key, value,
            ]
            if not _run(argv, runner, timeout):
                return "failed"
    reparse = wake.power_command("reparseConfiguration", which)
    if reparse is not None and not _run(reparse, runner, timeout):
        return "failed"
    return "configured"
