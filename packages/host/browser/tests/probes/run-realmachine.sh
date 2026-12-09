#!/usr/bin/env bash
# Real-machine regression probe for the embedded browser (R-4 frame index).
#
# Runs the ACTUAL runtime + real Electron adapter + the real `browser_*` tool
# registrations inside a real Electron main process (Xvfb), against real
# loopback pages over real CDP. Evidence JSON goes to $PROBE_DIR (default:
# <package>/node_modules/.probe-out, which is gitignored; never into temp/).
#
#   bash tests/probes/run-realmachine.sh
#
# The R-1/R-2/R-3/R-6 outlet probes and the credential-window probe were
# removed with the 2026-12-08 owner decision (the agent sees what the employee
# sees: no text redaction, no credential window), and with them the
# `--pristine` red-baseline mode that only those probes used.
#
# Requirements: Linux + xvfb-run (the Electron-less regression lock lives in
# tests/audit-0913.spec.ts and runs in `vitest run`).
set -euo pipefail
cd "$(dirname "$0")/../.."   # packages/host/browser
PKG_ROOT="$PWD"
ELECTRON="${ELECTRON:-$PKG_ROOT/node_modules/electron/dist/electron}"
PROBE_DIR="${PROBE_DIR:-$PKG_ROOT/node_modules/.probe-out}"
mkdir -p "$PROBE_DIR"

if [ ! -x "$ELECTRON" ]; then
  echo "electron binary not found at $ELECTRON" >&2
  exit 2
fi

PROBES="frame-index-probe"
PROBE_EXPECT="green"
RUN_ROOT="$PKG_ROOT"

# A fresh profile per run: a killed Electron leaves caches behind and the
# next start can block on them.
RUN_HOME="$PROBE_DIR/home-$RANDOM-$$"
mkdir -p "$RUN_HOME"
status=0
for probe in $PROBES; do
  echo "== $probe =="
  # --experimental-transform-types: the sources use TypeScript parameter
  # properties, which Node's strip-only type stripping rejects.
  # HOME/XDG are redirected: /root/.config is read-only here and Electron
  # otherwise spends the run failing to create its cache directories.
  if HOME="$RUN_HOME" XDG_CONFIG_HOME="$RUN_HOME/.config" PROBE_EXPECT="$PROBE_EXPECT" \
    PROBE_OUT="$PROBE_DIR/$probe.json" NODE_OPTIONS=--experimental-transform-types \
    xvfb-run -a "$ELECTRON" --no-sandbox "$RUN_ROOT/tests/probes/$probe.mjs" >"$PROBE_DIR/$probe.log" 2>&1; then
    echo "   PASS  ($PROBE_DIR/$probe.json)"
  else
    echo "   FAIL  ($PROBE_DIR/$probe.log)" >&2
    status=1
  fi
done
exit $status
