#!/usr/bin/env bash
# Root entry point inside the Fedora container (see the `desktop` CI job):
#   docker run --device /dev/udmabuf -v "$PWD:/src:ro" -v "$OUT:/out" fedora:<v> /src/tests/ci/container-run.sh
# Installs Plasma's compositor and test deps, installs DSH, then runs
# desktop-session.sh as an unprivileged user. KWin renders in software
# (llvmpipe) only through /dev/udmabuf; without it ScreenShot2 crashes KWin.
set -euo pipefail
DSH_VERSION="${DSH_VERSION:-0.2.2-rc.5}"

dnf -y -q install --setopt=install_weak_deps=False \
  tar xz git procps-ng util-linux which findutils libcap gdb \
  kwin kf6-kservice mesa-dri-drivers mesa-libEGL mesa-libGLES dbus-daemon dbus-tools at-spi2-core \
  gtk4 gobject-introspection python3 python3-gobject python3-dbus python3-pillow libei spectacle
dnf -y -q install nodejs24 nodejs24-npm 2>/dev/null || dnf -y -q install nodejs nodejs-npm
for bin in node npm; do
  command -v "$bin" >/dev/null || ln -sf "$(ls /usr/bin/${bin}-24 /usr/bin/${bin}24 2>/dev/null | head -1)" "/usr/local/bin/$bin"
done
rpm -q kwin libei gtk4 | tee /out/versions.txt
node --version | tee -a /out/versions.txt

# Fedora gives kwin_wayland cap_sys_nice; the container's bounding set refuses that exec.
setcap -r "$(readlink -f /usr/bin/kwin_wayland)"
ls -l /dev/udmabuf && chmod 666 /dev/udmabuf

npm install -g --no-fund --no-audit "@deepseek-ai/dsh@$DSH_VERSION"
dsh --version | tee -a /out/versions.txt

useradd -m ci
cp -a /src /home/ci/dsh-cu && chown -R ci:ci /home/ci/dsh-cu /out
exec runuser -u ci -- env HOME=/home/ci PATH="$PATH" OUT=/out \
  dbus-run-session -- /home/ci/dsh-cu/tests/ci/desktop-session.sh
