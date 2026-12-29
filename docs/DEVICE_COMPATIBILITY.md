# Device Compatibility Matrix

Agent Pungoe runs as an Acode plugin on Android. It does **not** require root.
On stock devices, Android shell access through local ADB or authorized Shizuku
runs as `uid=2000(shell)`. The `uid=0` account inside Acode Terminal's Alpine
PRoot is confined to that user space and does not grant Android root access.

Two execution surfaces matter on every device:

- **SAF workspace tools**: read/write/edit inside the folder opened in Acode.
- **Terminal-backed Alpine PRoot**: `bash` from the plugin, shells, package
  managers, and local `adb` commands. Workspace files outside SAF may still be
  subject to Android's scoped-storage rules.

## Tested baseline

| Device     | OS                       | Verified on hardware  | Shell identity                  | Notes                                                                                                                                                 |
| ---------- | ------------------------ | --------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| vivo V2158 | Android 14 (Funtouch OS) | Yes — non-root, stock | `uid=2000(shell)` via local ADB | Primary test device for Agent Pungoe screenshots and non-root ADB flows. Alpine PRoot and SAF workspaces work without unlocking or rooting the phone. |

Everything outside the tested baseline below is community-reported or expected
from Android/OEM behavior. It has **not** been independently verified by the
maintainers on each model and firmware build.

## OEM matrix

| OEM / skin                                 | Android versions covered          | SAF workspace | Alpine PRoot | Local ADB `uid=2000`                                 | Shizuku `rish`                                                            | Background reliability                                                 |
| ------------------------------------------ | --------------------------------- | ------------- | ------------ | ---------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| vivo / iQOO · Funtouch OS                  | Tested: Android 14 (`vivo V2158`) | Verified      | Verified     | Verified as `uid=2000(shell)`                        | Expected when Shizuku is authorized; not separately verified on this unit | Good after enabling Autostart and background power use                 |
| Xiaomi / Redmi / POCO · HyperOS (and MIUI) | Android 11–15, expected           | Expected      | Expected     | Expected; Wireless Debugging support varies by build | Expected after authorization                                              | Aggressive background limits; configure autostart and battery manually |
| OPPO / realme / OnePlus · ColorOS          | Android 11–15, expected           | Expected      | Expected     | Expected; wireless pairing UI varies by build        | Expected after authorization                                              | May drop background processes when battery optimization is strict      |
| Samsung · One UI                           | Android 11–15, expected           | Expected      | Expected     | Expected; Wireless Debugging on modern builds        | Expected after authorization                                              | Usually stable after adding Acode to Never sleeping apps               |
| Google Pixel · stock Android               | Android 11–15 notes               | Expected      | Expected     | Expected as `uid=2000(shell)`                        | Expected after authorization                                              | Minimal OEM restrictions; standard Android background limits apply     |

## vivo / iQOO · Funtouch OS

- **Hardware-tested:** vivo V2158 on Android 14, non-root, local ADB verified as
  `uid=2000(shell)`.
- Enable Developer options: Settings → About phone → Software information → tap
  Build number seven times.
- Enable Wireless Debugging and pair/connect from Alpine PRoot, or use USB ADB.
  Verify with `id`; stock Android ADB must report `uid=2000(shell)`, not root.
- Allow background work: Settings → Apps → Special app access → Autostart →
  enable Acode. Also allow background power consumption under Settings →
  Battery → Background power consumption management.
- Some Funtouch builds label menus differently (`Apps & notifications` instead
  of `Apps`). Keep the screen on during initial pairing if the pairing dialog
  times out.

## Xiaomi / Redmi / POCO · HyperOS

- Not hardware-verified by maintainers. Wireless Debugging and local ADB are
  available on most Android 11+ HyperOS builds, but MIUI/HyperOS occasionally
  disables ADB over Wi-Fi after reboot or screen-off.
- Developer options: Settings → About phone → Detailed info and specs → tap OS
  version seven times, then open Additional settings → Developer options.
- Background survival: Settings → Apps → Permissions → Background autostart →
  enable Acode; Settings → Apps → Manage apps → Acode → Battery saver → No
  restrictions.
- If local ADB disconnects, reconnect Wireless Debugging in Developer options
  and verify `uid=2000(shell)` again. Some builds also gate shell operations
  behind "USB debugging (Security settings)"; only enable it if needed and
  understand the extra permission it grants.

## OPPO / realme / OnePlus · ColorOS

- Not hardware-verified by maintainers. ColorOS supports Wireless Debugging on
  Android 11+, but aggressive battery management can kill background processes.
- Developer options: Settings → About device → Version → tap Version number
  seven times, then open Additional settings (or System & updates) → Developer
  options.
- Background survival: Settings → Apps → Auto launch → enable Acode; Settings →
  Battery → Power saving settings → App battery management → Acode → Allow
  background activity.
- Keep the screen awake while pairing. If mDNS discovery does not find the
  device, pair manually with the code shown in Wireless Debugging and connect
  to `127.0.0.1:<port>` from Alpine.

## Samsung · One UI

- Not hardware-verified by maintainers. One UI on Android 11+ provides
  Wireless Debugging under Developer options.
- Developer options: Settings → About phone → Software information → tap Build
  number seven times, then return to Settings → Developer options.
- Background survival: Settings → Battery → Background usage limits → Never
  auto sleeping apps (or Never sleeping apps) → add Acode. Also set Settings →
  Apps → Acode → Battery → Unrestricted.
- After reboot, open Acode once so Android allows background work. Reconnect
  Wireless Debugging if the local ADB endpoint is gone.

## Google Pixel · Android 11–15

- Pixel hardware is not part of the maintainers' verified device set. The
  Android 15 emulator used for consent/ad checks is a test environment, not a
  hardware compatibility claim.
- **Android 11–12:** Wireless Debugging was introduced in Android 11; Android
  12+ adds pairing codes. Enable Developer options, turn on Wireless Debugging,
  pair, then connect from Alpine and verify `uid=2000(shell)`.
- **Android 13–14:** Local ADB still runs as `uid=2000(shell)`. Shizuku's
  `rish` fallback needs `/system/bin/app_process` and, on Android 14+, a
  read-only Shizuku dex file (`chmod 400`); this path is unavailable when PRoot
  hides `app_process`, so local ADB is the primary route.
- **Android 15:** Expect the same non-root `uid=2000(shell)` model, with standard
  Android background-service limits. Verify wireless debugging and background
  execution on your exact build.
- Pixel builds have minimal OEM power killers; standard battery optimization
  exclusions are still useful for long-running bridge or preview daemons.

## Known constraints on every OEM

- Non-root Android shell access cannot read app-private `/data` directories or
  modify system partitions. Agent Pungoe reports those limits instead of
  pretending to have root.
- Wireless debugging must usually be on the same Wi-Fi network or phone
  hotspot. OEM mDNS implementations can be flaky; manual `adb pair` +
  `adb connect 127.0.0.1:<port>` is the fallback.
- Battery optimization can stop the MCP bridge daemon (`127.0.0.1:8780`),
  terminal shells, or preview servers. Whitelist Acode before long runs.
- `rish` needs Android's `app_process` and Shizuku authorization; inside many
  PRoot setups it is unavailable, so verify `id` and prefer local ADB when it
  fails.
- SAF workspaces use Acode's file APIs. Terminal-backed commands only map
  workspaces that Acode Terminal exposes on its filesystem.

## Reporting compatibility

When reporting an issue, include the device model, Android version, OEM skin
and build, Acode version, workspace mode (SAF or Terminal), the relevant
output of `id`, and whether local ADB or Shizuku was used. Do not include
tokens, IP addresses, personal file paths, or other private data.
