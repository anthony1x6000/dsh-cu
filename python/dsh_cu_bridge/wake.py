"""Wake a display that idle power management turned off.

The desktop is allowed to blank its output when nobody is using it, and an
agent's first capture or click after that would otherwise hit a black panel:
an idle screen is exactly the state a remote computer-use bridge spends most
of its time in. Each operation that actually needs the desktop asks KDE's
PowerDevil to wake it before doing any work.

A wake is best-effort. Missing tools, a missing session bus or a slow power
daemon must never fail the operation the caller came for; the desktop can still
answer window and accessibility queries without waking.
"""

from __future__ import annotations

import os
import shutil
import subprocess
from collections.abc import Callable, Mapping
from typing import Any

#: Operations that inspect state or the bridge itself and never need a lit
#: display. Everything else is "the agent is using the desktop".
NO_WAKE_OPS = frozenset({
    "status",
    "shutdown",
    "sleep",
    "window.list",
    "pointer.position",
    "clipboard",
    "flatpak.info",
    "a11y.tree",
    "a11y.find",
    "a11y.windows",
})

#: PowerDevil's session-bus object and the method that resets output blanking.
POWER_SERVICE = "org.kde.Solid.PowerManagement"
POWER_PATH = "/org/kde/Solid/PowerManagement"
POWER_METHOD = "wakeup"

#: A hang in the power daemon must not stall a click for the full request budget.
WAKE_TIMEOUT_S = 2.0


def needs_wake(op: str) -> bool:
    """Whether an operation is agent use of the desktop rather than a probe."""
    return op not in NO_WAKE_OPS


def enabled(env: Mapping[str, str] | None = None) -> bool:
    """Whether waking is enabled; DSH_CU_WAKE=off turns it off."""
    source = os.environ if env is None else env
    return source.get("DSH_CU_WAKE", "").strip().lower() not in ("0", "off", "false", "no")


def command(
    which: Callable[[str], str | None] = shutil.which,
) -> list[str] | None:
    """The argv that wakes KDE's display, or None when no supported tool exists."""
    return power_command(POWER_METHOD, which)


def power_command(
    method: str,
    which: Callable[[str], str | None] = shutil.which,
) -> list[str] | None:
    """The argv that calls a PowerDevil method, or None when no supported tool exists.

    qdbus6 is preferred (Qt 6, the toolkit of the session being driven);
    busctl covers a session without the Qt tools.
    """
    if which("qdbus6"):
        return ["qdbus6", POWER_SERVICE, POWER_PATH, method]
    if which("busctl"):
        return ["busctl", "--user", "call", POWER_SERVICE, POWER_PATH, POWER_SERVICE, method]
    return None


def ensure_awake(
    *,
    env: Mapping[str, str] | None = None,
    which: Callable[[str], str | None] = shutil.which,
    runner: Callable[..., Any] = subprocess.run,
    timeout: float = WAKE_TIMEOUT_S,
) -> str:
    """Ask the desktop to wake; return ``disabled``, ``unavailable``, ``awake`` or ``failed``.

    The result is diagnostic only: callers never fail because the wake did not.
    """
    if not enabled(env):
        return "disabled"
    argv = command(which)
    if argv is None:
        return "unavailable"
    try:
        completed = runner(
            argv,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return "failed"
    return "awake" if getattr(completed, "returncode", 1) == 0 else "failed"
