#!/bin/sh
# Acode Sovereign — Alpine PRoot environment setup (idempotent).
# Run inside Acode Terminal:  sh setup-sovereign-env.sh
# Installs: git, node, python3, ripgrep, jq, curl (+ optional android-tools for Wireless ADB).
# Safe to re-run: already-installed packages are skipped by apk, dirs are mkdir -p.
set -eu

log() { printf '[sovereign-env] %s\n' "$*"; }

if ! command -v apk >/dev/null 2>&1; then
  log "apk not found — this script must run inside Alpine (Acode Terminal). Aborting."
  exit 1
fi

log "updating apk index..."
apk update >/dev/null

# Core toolchain Sovereign features depend on:
# - git: Shadow Git snapshots
# - nodejs: MCP bridge daemon + local MCP servers
# - python3: user scripts / codemode helpers
# - ripgrep, jq: fast search + JSON handling in shell hooks and relays
# - curl: Alpine HTTP relay
log "installing core packages (git nodejs python3 ripgrep jq curl)..."
apk add --no-cache git nodejs python3 ripgrep jq curl

# Optional: Wireless ADB (device_adb tool). Failure here never blocks the core setup.
if apk add --no-cache android-tools >/dev/null 2>&1; then
  log "android-tools installed (Wireless ADB available)."
else
  log "android-tools skipped (optional). Wireless ADB tool will report how to install it later."
fi

if command -v adb >/dev/null 2>&1; then
  if adb devices 2>/dev/null | grep -q '^127\.0\.0\.1:5555[[:space:]]*device[[:space:]]*$'; then
    log "Local ADB 127.0.0.1:5555 ready."
  else
    log "Local ADB 127.0.0.1:5555 not connected. Try device_adb auto_connect."
  fi
fi

# Sovereign dirs for daemon logs.
mkdir -p "$HOME/.sovereign/daemons"
if [ -f "$HOME/.sovereign/mcp-bridge-daemon.mjs" ]; then
  log "MCP bridge daemon present at ~/.sovereign/mcp-bridge-daemon.mjs"
else
  log "Acode's device_daemon start tool installs the MCP bridge when the command uses ~/.sovereign/mcp-bridge-daemon.mjs."
  log "For manual setup, extract mcp-bridge-daemon.mjs from plugin.zip into ~/.sovereign/."
fi

log "versions:"
git --version | head -1 || true
node --version || true
python3 --version || true
rg --version | head -1 || true
jq --version || true

log "done. With ~/.sovereign/mcp.presets.json configured, start the bridge with device_daemon or run:"
log "  nohup node ~/.sovereign/mcp-bridge-daemon.mjs > ~/.sovereign/daemons/mcp-bridge.log 2>&1 &"
