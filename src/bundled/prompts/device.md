---
description: Control the Android device — app UI, settings, daemons, webhooks, optional Wireless ADB
---

Operate the device for: $ARGUMENTS

1. App/UI work: `pungoe_ui` snapshot first, act by ref. Settings via `pungoe_settings` lookup then `pungoe_update_settings`; commands via `pungoe_commands`.
2. Background services (Terminal folders): `device_daemon` for the MCP bridge and user daemons — start/health/logs as needed.
3. Local automations: `device_webhook` for localhost/LAN triggers.
4. Wireless ADB (`device_adb`, experimental): only if pairing is already set up; re-read the current port, never assume an old one. Degrade gracefully if `adb` is missing.
   Purchases/ads/sponsorship UI stay manual — tell the operator instead.
