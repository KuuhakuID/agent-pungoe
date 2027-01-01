---
name: android-device-ops
description: Operate the Android device and Acode itself via pungoe_ui, device_daemon, webhooks, and optional Wireless ADB
---

# Android Device Ops

Use when the task touches the device: app UI, settings, plugins, daemons, intents, logs, or battery.

## In-app (always available)

- `pungoe_ui` snapshot → click/type by ref. Free navigation needs no approval; changes ask per permission mode; destructive taps always ask (unless God Mode is on).
- `pungoe_settings` / `pungoe_update_settings`, `pungoe_commands` / `pungoe_run_command`, `pungoe_plugins` for app-level work. Look keys/values up before changing them; never guess setting keys.
- Purchases, ads, and sponsorship UI are off-limits — ask the operator to do those by hand.

## Background services (Terminal folders)

- `device_daemon` start/stop/logs/health/list for Alpine services (MCP bridge on :8780, user servers).
- `device_webhook` for local HTTP triggers; Alpine relay fallback is automatic on WebView blocks.

## Wireless ADB (experimental, optional)

- Run `device_adb auto_connect` to check Android shell access and Shizuku, then use `action=shell` with `command`. Authorized access runs as `uid=2000(shell)`. Stock unrooted Android provides no kernel `uid=0` through this tool.
- After reboot, enable Wi-Fi and Wireless Debugging. `device_adb reconnect` discovers the current TLS port via mDNS and can promote to `adb tcpip 5555` with shell approval. The bundled `sh adb-reconnect.sh` probes the same paths. Add `--tcpip` to try promotion. Wireless Debugging pairing is required before connecting to its TLS port.
- Shizuku `Start on boot` may need `WRITE_SECURE_SETTINGS`. `auto_connect` and `shell` can fall back to `~/.sovereign/shizuku/rish` when Android `app_process` is available and Shizuku authorizes the caller. Acode builds without `API_V23` may be denied. Android 14+ requires a read-only `rish_shizuku.dex`. Tap, swipe, intent, logcat, and battery require ADB.
