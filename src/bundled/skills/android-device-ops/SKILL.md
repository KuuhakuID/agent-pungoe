---
name: android-device-ops
description: Operate the Android device and Acode itself via acode_ui, device_daemon, webhooks, and optional Wireless ADB
---

# Android Device Ops

Use when the task touches the device: app UI, settings, plugins, daemons, intents, logs, or battery.

## In-app (always available)

- `acode_ui` snapshot → click/type by ref. Free navigation needs no approval; changes ask per permission mode; destructive taps always ask (unless God Mode is on).
- `acode_settings` / `acode_update_settings`, `acode_commands` / `acode_run_command`, `acode_plugins` for app-level work. Look keys/values up before changing them; never guess setting keys.
- Purchases, ads, and sponsorship UI are off-limits — ask the operator to do those by hand.

## Background services (Terminal folders)

- `device_daemon` start/stop/logs/health/list for Alpine services (MCP bridge on :8780, user servers).
- `device_webhook` for local HTTP triggers; Alpine relay fallback is automatic on WebView blocks.

## Wireless ADB (experimental, optional)

- Run `device_adb` with `action=auto_connect` to verify Android shell access and Shizuku status. Use `action=shell` with `command`, or run `adb -s 127.0.0.1:5555 shell <cmd>` directly in Alpine when local ADB is connected.
- Authorized ADB gives elevated non-root access (`uid=2000`) for `pm`, `am`, `settings`, `appops`, `dumpsys`, `logcat`, `cmd`, `input` and `screencap`. Kernel `uid=0` (`su`) is unavailable on stock unrooted Android 14.
- `device_adb` pair/connect needs Wireless Debugging pairing; the port changes after reconnect/reboot on Android 11+ — re-read the displayed port, never hardcode an old one.
- tap/swipe/intent/logcat/battery all degrade gracefully when `adb` is absent. Never let ADB experiments block the main task.
