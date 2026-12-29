#!/bin/sh
# Recover non-root Android shell access from Alpine after a reboot.
set -eu

local_adb=127.0.0.1:5555
promote=false
if [ "$#" -eq 1 ] && [ "$1" = "--tcpip" ]; then
    promote=true
elif [ "$#" -ne 0 ]; then
    printf 'Usage: sh adb-reconnect.sh [--tcpip]\n' >&2
    exit 1
fi

mdns_endpoints() {
    # Validate untrusted mDNS fields before passing them to adb. Keep loopback first.
    LC_ALL=C awk -v addresses="$1" '
    function ipv4(address, parts, n, i) {
        n = split(address, parts, /[.]/)
        if (n != 4) return 0
        for (i = 1; i <= n; i++)
            if (parts[i] !~ /^(0|[1-9][0-9]?[0-9]?)$/ || parts[i] + 0 > 255) return 0
        return 1
    }
    function groups(address, parts, n, i) {
        if (address == "") return 0
        n = split(address, parts, ":")
        for (i = 1; i <= n; i++)
            if (parts[i] !~ /^[0-9A-Fa-f]+$/ || length(parts[i]) > 4) return -1
        return n
    }
    function ipv6(address, tail, compression, left, right) {
        if (index(address, ".")) {
            tail = address
            sub(/^.*:/, "", tail)
            if (tail == address || !ipv4(tail)) return 0
            address = substr(address, 1, length(address) - length(tail)) "0:0"
        }
        compression = index(address, "::")
        if (!compression) return groups(address) == 8
        left = groups(substr(address, 1, compression - 1))
        right = groups(substr(address, compression + 2))
        return left >= 0 && right >= 0 && left + right < 8
    }
    function valid_endpoint(endpoint, address, port) {
        port = endpoint
        sub(/^.*:/, "", port)
        if (port !~ /^[0-9]+$/ || length(port) > 5 || port + 0 < 1 || port + 0 > 65535) return 0
        address = substr(endpoint, 1, length(endpoint) - length(port) - 1)
        if (address ~ /^\[[0-9A-Fa-f:.]+\]$/) return ipv6(substr(address, 2, length(address) - 2))
        return ipv4(address)
    }
    BEGIN {
        n = split(addresses, ips, /[[:space:]]+/)
        for (i = 1; i <= n; i++) {
            ip = tolower(ips[i])
            if (ip ~ /^127[.]/ || ip == "::1") continue
            if (ipv4(ip)) { own[ip] = 1; known = 1 }
            else if (ipv6(ip)) { own["[" ip "]"] = 1; known = 1 }
        }
    }
    { sub(/\r$/, "") }
    NF == 3 && $1 ~ /^[A-Za-z0-9][A-Za-z0-9_.-]*$/ && $2 ~ /^_adb-tls-connect[.]_tcp[.]?$/ && valid_endpoint($3) {
        if (seen[$3]++) next
        host = tolower($3)
        sub(/:[0-9]+$/, "", host)
        if (host ~ /^(127[.]|\[::1\]$)/) loopback[++local_count] = $3
        else if (!known || host in own) remote[++remote_count] = $3
    }
    END {
        for (i = 1; i <= local_count && count < 3; i++) { print loopback[i]; count++ }
        for (i = 1; i <= remote_count && count < 3; i++) { print remote[i]; count++ }
    }'
}

shell_ready() {
    timeout 8 adb devices 2>/dev/null | awk -v serial="$1" '
        $1 == serial && $2 == "device" { online = 1 }
        END { exit !online }
    ' || return 1
    identity=$(timeout 8 adb -s "$1" shell id 2>/dev/null) || return 1
    printf '%s\n' "$identity" | grep -Eq '^uid=2000\(shell\)([[:space:]]|$)'
}

report_adb() {
    shizuku='not detected'
    if timeout 8 adb -s "$2" shell ps -ef 2>/dev/null | grep -i shizuku | grep -qv grep; then
        shizuku=running
    fi
    printf '%s connected to %s as uid=2000(shell). Shizuku: %s.%s\n' "$1" "$2" "$shizuku" "${3:-}"
}

if command -v adb >/dev/null 2>&1; then
    if shell_ready "$local_adb" || {
        timeout 8 adb connect "$local_adb" >/dev/null 2>&1 || true
        shell_ready "$local_adb"
    }; then
        report_adb adb-local "$local_adb"
        exit 0
    fi

    addresses=$(timeout 2 hostname -i 2>/dev/null; timeout 2 ip -o addr show 2>/dev/null |
        awk '$3 ~ /^inet6?$/ {split($4, a, "/"); print a[1]}' || true)
    endpoints=$(timeout 8 adb mdns services 2>/dev/null | mdns_endpoints "$addresses" || true)
    promotion_note=''
    while IFS= read -r endpoint; do
        [ -n "$endpoint" ] || continue
        timeout 8 adb connect "$endpoint" >/dev/null 2>&1 || true
        shell_ready "$endpoint" || continue
        if [ "$promote" = true ]; then
            promote=false
            timeout 10 adb -s "$endpoint" tcpip 5555 >/dev/null 2>&1 || true
            sleep 2
            timeout 8 adb connect "$local_adb" >/dev/null 2>&1 || true
            if shell_ready "$local_adb"; then
                report_adb adb-local "$local_adb" ' Promoted to TCP port 5555.'
                exit 0
            fi
            promotion_note=' TCP port 5555 promotion did not stick.'
            if ! shell_ready "$endpoint"; then
                timeout 8 adb connect "$endpoint" >/dev/null 2>&1 || true
                shell_ready "$endpoint" || continue
            fi
        fi
        report_adb adb-tls "$endpoint" "$promotion_note"
        exit 0
    done <<EOF
$endpoints
EOF
else
    printf 'adb is unavailable. Install android-tools in Alpine for Wireless Debugging.\n' >&2
fi

rish="$HOME/.sovereign/shizuku/rish"
dex="$HOME/.sovereign/shizuku/rish_shizuku.dex"
if ps -ef 2>/dev/null | grep -i shizuku | grep -qv grep; then
    printf 'Shizuku process detected.\n'
fi
if [ -L "$rish" ] || [ ! -f "$rish" ] || [ ! -x "$rish" ]; then
    printf 'rish needs an executable regular file at %s.\n' "$rish" >&2
elif [ -L "$dex" ] || [ ! -f "$dex" ]; then
    printf 'rish_shizuku.dex is missing or a symlink.\n' >&2
elif [ ! -x /system/bin/app_process ]; then
    printf 'rish needs /system/bin/app_process, unavailable in this PRoot.\n' >&2
elif [ -w "$dex" ] && ! chmod 400 "$dex" 2>/dev/null; then
    printf 'Android 14+ requires read-only dex. chmod 400 failed.\n' >&2
elif RISH_APPLICATION_ID="${RISH_APPLICATION_ID:-com.foxdebug.acode}"
    export RISH_APPLICATION_ID
    identity=$(timeout 5 "$rish" -c id 2>&1) &&
    printf '%s\n' "$identity" | grep -Eq '^uid=2000\(shell\)([[:space:]]|$)'; then
    printf 'Shizuku rish fallback connected as uid=2000(shell).\n'
    exit 0
else
    printf 'rish did not verify uid=2000(shell). Check Shizuku authorization and Acode API_V23 support.\n' >&2
fi

printf '%s\n' 'After reboot, turn on Wi-Fi and enable Shizuku Start-on-boot or Wireless Debugging (pair if needed).' \
    'Retry sh adb-reconnect.sh [--tcpip] or device_adb reconnect, or run adb tcpip 5555 over USB.' >&2
exit 1
