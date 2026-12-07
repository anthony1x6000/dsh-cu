#!/usr/bin/env bash
# Run inside a Plasma 6 container as an unprivileged user:
#   dbus-run-session -- tests/ci/desktop-session.sh
# Boots a virtual-output KWin, then (inside it) runs the live bridge checks and
# a scripted DSH headless session against tests/ci/fake_llm.py. No API key: the
# "model" is the script. Artifacts land in $OUT.
set -euo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
OUT="${OUT:-$ROOT/.ci-out}"
mkdir -p "$OUT"

if [ "${DSH_CU_INSIDE:-}" != 1 ]; then
  export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/xdg-$UID}"
  mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
  # KWin gates ScreenShot2 and EIS on a .desktop grant for the caller's executable,
  # read through KSycoca at startup, so install it before KWin starts.
  apps="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
  mkdir -p "$apps"
  cat > "$apps/dsh-cu-bridge.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=dsh-cu bridge
Exec=$(readlink -f "$(command -v python3)")
NoDisplay=true
X-KDE-DBUS-Restricted-Interfaces=org.kde.KWin.ScreenShot2,org.kde.KWin.EIS.RemoteDesktop
EOF
  kbuildsycoca6 --noincremental >/dev/null 2>&1 || true
  echo "== starting kwin_wayland (virtual output)"
  rc=0
  # Debug categories make a failure point visible in kwin.log.
  export QT_LOGGING_RULES="kwin_*.debug=true" QT_FORCE_STDERR_LOGGING=1
  kwin=(kwin_wayland --virtual --no-lockscreen --width 1280 --height 800
        --exit-with-session "$ROOT/tests/ci/desktop-session.sh")
  if command -v gdb >/dev/null; then
    kwin=(gdb -q -batch -return-child-result -ex run -ex "thread apply all bt 25" --args "${kwin[@]}")
  fi
  DSH_CU_INSIDE=1 OUT="$OUT" "${kwin[@]}" > "$OUT/kwin.log" 2>&1 || rc=$?
  echo "kwin exited $rc"
  if [ ! -f "$OUT/result" ]; then
    echo "inner session never finished; kwin log (backtrace if it crashed):"
    grep -A60 -m1 "received signal\|^Thread 1" "$OUT/kwin.log" || tail -60 "$OUT/kwin.log"
    exit 1
  fi
  cat "$OUT/summary.txt" 2>/dev/null || true
  exit "$(cat "$OUT/result")"
fi

# --- inside the compositor ----------------------------------------------------
fail=0
# Any unexpected exit (set -e) is a failure, never a silent pass.
trap 'rc=$?; [ "$rc" -ne 0 ] && fail=1; echo "$fail" > "$OUT/result"' EXIT
# No GPU in CI: GTK draws with cairo instead of GL.
export GDK_BACKEND=wayland QT_QPA_PLATFORM=wayland NO_AT_BRIDGE=0 GTK_A11Y=atspi GSK_RENDERER=cairo
export DSH_CU_SCREENSHOT_DIR="$OUT/shots" DSH_CU_STATE_DIR="$OUT/state"
mkdir -p "$DSH_CU_SCREENSHOT_DIR"
echo "WAYLAND_DISPLAY=${WAYLAND_DISPLAY:-unset}" | tee "$OUT/summary.txt"

echo "== integration.py (strict)" | tee -a "$OUT/summary.txt"
python3 "$ROOT/tests/ci/echo_app.py" > "$OUT/echo-integration.log" 2>&1 &
echo_pid=$!
if ! BRIDGE="$ROOT/bin/dsh-cu-bridge" python3 - <<'EOF'
import json, os, subprocess, sys, time
deadline = time.monotonic() + 30
out = ""
while time.monotonic() < deadline:
    out = subprocess.run([os.environ["BRIDGE"], "window.list", "{}"], capture_output=True, text=True).stdout
    try:
        if any("dsh-cu echo" in w["caption"] for w in json.loads(out)["result"]["windows"]):
            sys.exit(0)
    except Exception:
        pass
    time.sleep(0.5)
print("echo app window never appeared; window.list said:", out[:2000])
sys.exit(1)
EOF
then
  echo "integration: echo app window never appeared" >> "$OUT/summary.txt"; fail=1
fi
if DSH_CU_STRICT=1 DSH_CU_SKIP="${DSH_CU_SKIP:-flatpak:,clipboard,read-only sandbox}" \
   python3 "$ROOT/tests/integration.py" 2>&1 | tee "$OUT/integration.log"; then
  echo "integration: PASS" >> "$OUT/summary.txt"
else
  echo "integration: FAIL" >> "$OUT/summary.txt"; fail=1
fi
kill "$echo_pid" 2>/dev/null || true
wait "$echo_pid" 2>/dev/null || true

echo "== DSH headless driven by the scripted model" | tee -a "$OUT/summary.txt"
export FAKE_LLM_PORT=18080 FAKE_LLM_VERDICT="$OUT/verdict.jsonl" FAKE_LLM_KEY=not-a-real-key
python3 "$ROOT/tests/ci/fake_llm.py" 2> "$OUT/fake-llm.log" &
llm_pid=$!

# write_patch <file> <model> [with-plugin]
write_patch() {
  {
    if [ "${3:-}" = with-plugin ]; then
      printf -- "- insert:\n    - id: dsh-cu-under-test\n      name: '%s'\n" "$ROOT/lib/index.js"
    fi
    cat <<EOF
- id: llm-pi-ai
  config:
    providers:
      fake:
        apiKeyEnv: FAKE_LLM_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:$FAKE_LLM_PORT/v1
        models:
          - id: scripted
          - id: control
- id: agent-default-model
  config:
    provider: fake
    model: $2
EOF
  } > "$1"
}

# run_headless <name> <patch>: run DSH headless, then require it to exit within
# 30 s of its final event. A process that lingers is dumped and killed.
run_headless() {
  local name="$1" patch="$2" pid rc=0 deadline
  (cd "$OUT" && exec dsh headless --patch "$patch" --permission-mode danger-full-access \
     --approval-policy never --json "Run the dsh-cu desktop scenario." \
     > "$OUT/$name.jsonl" 2> "$OUT/$name.err") &
  pid=$!
  deadline=$((SECONDS + 300))
  while kill -0 "$pid" 2>/dev/null && ! grep -q '"type":"final"' "$OUT/$name.jsonl" 2>/dev/null; do
    [ "$SECONDS" -ge "$deadline" ] && break
    sleep 1
  done
  deadline=$((SECONDS + 30))
  while kill -0 "$pid" 2>/dev/null && [ "$SECONDS" -lt "$deadline" ]; do sleep 1; done
  if kill -0 "$pid" 2>/dev/null; then
    echo "$name: DSH still running 30 s after its final event" | tee -a "$OUT/summary.txt"
    { echo "## process tree"; ps -ef --forest; echo "## dsh fds"; ls -l "/proc/$(pgrep -P "$pid" -n || echo "$pid")/fd" 2>&1; } \
      > "$OUT/$name.linger.txt" 2>&1
    pkill -TERM -P "$pid" 2>/dev/null || true; kill -TERM "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    return 124
  fi
  wait "$pid" || rc=$?
  echo "$name: dsh headless exit $rc" | tee -a "$OUT/summary.txt"
  return "$rc"
}

write_patch "$OUT/control.patch.yml" control
control_rc=0; run_headless control "$OUT/control.patch.yml" || control_rc=$?

write_patch "$OUT/headless.patch.yml" scripted with-plugin
dsh_rc=0; run_headless headless "$OUT/headless.patch.yml" || dsh_rc=$?
kill "$llm_pid" 2>/dev/null || true

verdict="$(tail -1 "$OUT/verdict.jsonl" 2>/dev/null || echo '{"verdict":"no verdict: DSH never reached the fake model"}')"
echo "verdict: $verdict" | tee -a "$OUT/summary.txt"
echo "control (no dsh-cu) exit: $control_rc" | tee -a "$OUT/summary.txt"
if [ "$dsh_rc" -ne 0 ] || ! grep -q '"SCENARIO PASSED"' <<<"$verdict"; then
  fail=1
  echo "--- headless.err"; tail -30 "$OUT/headless.err"
  echo "--- tool events"; grep -E '"type":"(tool_call|tool_result|error|final)"' "$OUT/headless.jsonl" | cut -c1-400 | tail -30
fi
