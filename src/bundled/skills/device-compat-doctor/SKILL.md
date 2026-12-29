---
name: device-compat-doctor
description: Diagnose storage, WebView, and authorized non-root ADB on Android devices and emulators.
---

# Android device compatibility

1. Record Android, Acode, OEM/model, and workspace mode. SAF `content://` uses Acode file tools. Terminal-backed Alpine uses `bash` when Executor is available. Probe with `uname -sm`, `id`, and `command -v adb curl`. PRoot root is confined to Alpine. On Android use `getprop ro.product.cpu.abi` and confirm `id` reports `uid=2000(shell)`.
2. Check the active WebView provider/version (`dumpsys webviewupdate` via authorized ADB or Android settings). The bundle targets Chrome 90. Reproduce on Chrome 90 or newer and capture the first error with sensitive values removed.
3. Check battery and background restrictions per app. Look for vivo background/autostart controls, Xiaomi Autostart and battery limits, OPPO Auto launch and background activity, and Samsung Sleeping apps. Labels and availability vary by Android build. Change settings only with the owner's approval.
4. Try `device_adb auto_connect` on the authorized local device. It probes `127.0.0.1:5555` and Wireless Debugging TLS via mDNS. Check Wi-Fi and pairing if needed. `device_adb reconnect` can restart adbd on TCP 5555, so respect approval and keep debugging on trusted networks.
5. In Shizuku, check service state after reboot and `Start on boot` if available. For `rish`, verify its executable, companion dex (read-only on Android 14+), Android `app_process`, and Shizuku authorization. Record any missing `API_V23` support. Continue file-level diagnostics when Android shell is unavailable.
