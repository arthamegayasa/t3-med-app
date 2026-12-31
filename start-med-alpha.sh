#!/usr/bin/env bash
# T3 Med: run the synthetic desktop profile from a Linux development checkout.
set -euo pipefail
umask 077
cd -- "$(dirname -- "$(realpath -- "$0")")"
root="$PWD"
profile="$root/.alpha1"
seed_node="$root/.scratch/tools/node_modules/.bin/node"
if [[ ! -x "$seed_node" ]]; then seed_node="$(type -P node)" || { echo 'Node is required. See docs/t3-med/ALPHA.md.' >&2; exit 1; }; fi
export PATH="$root/.scratch/tools/node_modules/.bin:$root/node_modules/.bin:/usr/bin:/bin"
electron="$root/apps/desktop/node_modules/electron/dist/electron"
if [[ ! -x "$electron" || ! -f apps/desktop/dist-electron/main.cjs || ! -f apps/server/dist/client/index.html ]]; then
  echo 'Build the Linux alpha first. See docs/t3-med/ALPHA.md.' >&2
  exit 1
fi
if ! grep -Fq '<meta name="t3med-profile" content="alpha1">' apps/server/dist/client/index.html; then
  echo 'Refusing a build without the Alpha 1 marker. See docs/t3-med/ALPHA.md.' >&2
  exit 1
fi
runtime="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
if [[ -z "${WAYLAND_DISPLAY:-}" && -z "${DISPLAY:-}" && -S "$runtime/wayland-1" ]]; then
  export WAYLAND_DISPLAY=wayland-1
fi
if [[ -z "${WAYLAND_DISPLAY:-}" && -z "${DISPLAY:-}" ]]; then
  echo 'Open a terminal in the Linux desktop session and run this launcher again.' >&2
  exit 1
fi
session="${XDG_SESSION_TYPE:-x11}"
if [[ -n "${WAYLAND_DISPLAY:-}" ]]; then session=wayland; fi
# Coordinate with offline recovery before seeding or opening a profile.
[[ ! -L "$profile" ]] || { echo 'Refusing linked profile.' >&2; exit 1; }
mkdir -p -- "$profile"
[[ -O "$profile" && "$(stat -c %a -- "$profile")" == 700 ]] || { echo 'A private profile is required.' >&2; exit 1; }
exec 9<"$profile"
flock -n 9 || { echo 'Profile in use or locking unavailable.' >&2; exit 1; }
for dir in "$profile" "$profile"/{data,data/userdata,home,workspace,config,cache,share,state} "$root/.scratch" "$root/.scratch/tmp"; do
  [[ ! -L "$dir" ]] || { echo "Refusing symlink: $dir" >&2; exit 1; }
  mkdir -p "$dir"
done
export TMPDIR="$root/.scratch/tmp" TMP="$root/.scratch/tmp" TEMP="$root/.scratch/tmp"
for file in "$profile"/data/userdata/t3med.sqlite{,-wal,-shm}; do
  [[ ! -L "$file" ]] || { echo "Refusing symlink: $file" >&2; exit 1; }
done
"$seed_node" apps/server/scripts/med/alpha.ts
cd apps/desktop
env -i PATH="$PATH" HOME="$profile/home" USER="$USER" SHELL=/bin/bash LANG="${LANG:-C.UTF-8}" \
  XDG_RUNTIME_DIR="$runtime" XDG_CONFIG_HOME="$profile/config" \
  XDG_CACHE_HOME="$profile/cache" XDG_DATA_HOME="$profile/share" XDG_STATE_HOME="$profile/state" \
  XDG_SESSION_TYPE="$session" DISPLAY="${DISPLAY:-}" WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-}" XDG_CURRENT_DESKTOP="${XDG_CURRENT_DESKTOP:-}" \
  TMPDIR="$TMPDIR" TMP="$TMP" TEMP="$TEMP" T3CODE_DISABLE_AUTO_UPDATE=1 T3CODE_TELEMETRY_ENABLED=false \
  T3CODE_HOME="$profile/data" T3MED_WORKSPACE="$profile/workspace" \
  "$electron" dist-electron/main.cjs
