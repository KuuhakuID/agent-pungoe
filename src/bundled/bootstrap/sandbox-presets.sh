#!/bin/sh
# Acode Sovereign — Alpine sandbox presets (POSIX sh, Toybox-safe).
# Run inside Acode Terminal / Alpine PRoot:
#   sh sandbox-presets.sh --list
#   sh sandbox-presets.sh --dry-run web-lite
#   sh sandbox-presets.sh python-data
#
# Presets only install curated Alpine packages. Nothing here starts daemons,
# changes Android system settings, or grants extra runtime permissions.
set -eu

log() { printf '[sandbox-presets] %s\n' "$*"; }

usage() {
  cat <<'EOF'
Usage: sh sandbox-presets.sh [options] <preset>

Options:
  --list        Print available preset names and exit.
  --dry-run     Print the apk commands without running them.
  --help        Show this help text.
  -h            Show this help text.

Presets:
  web-lite       Node.js, npm, git, curl and ripgrep for web projects.
  python-data    Python 3, pip, sqlite and jq for data scripts.
  android-ops    adb (android-tools), git, nodejs and curl for device work.
  security-audit git, jq, curl, ripgrep and openssl for read-only audits.
EOF
}

list_presets() {
  printf '%s\n' web-lite python-data android-ops security-audit
}

# Print the space-separated package list for a preset. Unsupported names fail.
packages_for() {
  case "$1" in
    web-lite) printf '%s\n' "git nodejs npm curl ripgrep" ;;
    python-data) printf '%s\n' "python3 py3-pip sqlite jq" ;;
    android-ops) printf '%s\n' "android-tools git nodejs curl" ;;
    security-audit) printf '%s\n' "git jq curl ripgrep openssl" ;;
    *)
      log "unknown preset: $1"
      log "run 'sh sandbox-presets.sh --list' to see available presets."
      return 1
      ;;
  esac
}

apply_preset() {
  preset="$1"
  dry_run="$2"
  packages=$(packages_for "$preset") || return 1
  if [ "$dry_run" = "1" ]; then
    log "dry-run: preset $preset"
    log "would run: apk update"
    # Word splitting is intentional: apk receives each package name separately.
    # shellcheck disable=SC2086
    log "would run: apk add --no-cache $packages"
    return 0
  fi
  if ! command -v apk >/dev/null 2>&1; then
    log "apk not found — run this script inside Alpine (Acode Terminal)."
    return 1
  fi
  log "applying preset: $preset"
  apk update >/dev/null
  # Word splitting is intentional: the preset list is a fixed allowlist above.
  # shellcheck disable=SC2086
  apk add --no-cache $packages
  log "preset $preset applied."
}

main() {
  if [ "$#" -eq 0 ]; then
    usage
    return 2
  fi
  dry_run=0
  preset=""
  for arg in "$@"; do
    case "$arg" in
      --list)
        list_presets
        return 0
        ;;
      --dry-run)
        dry_run=1
        ;;
      --help|-h)
        usage
        return 0
        ;;
      --*)
        log "unknown option: $arg"
        usage
        return 2
        ;;
      *)
        if [ -n "$preset" ]; then
          log "only one preset may be selected at a time."
          return 2
        fi
        preset="$arg"
        ;;
    esac
  done
  if [ -z "$preset" ]; then
    log "missing preset name."
    usage
    return 2
  fi
  apply_preset "$preset" "$dry_run"
}

main "$@"
