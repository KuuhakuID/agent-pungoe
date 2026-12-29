#!/bin/sh
# Recover non-root Android shell access from Alpine after a reboot.
set -eu

local_adb=127.0.0.1:5555
promote=false
doctor=false
if [ "$#" -eq 1 ] && [ "$1" = "--tcpip" ]; then
    promote=true
elif [ "$#" -eq 1 ] && [ "$1" = "--doctor" ]; then
    doctor=true
elif [ "$#" -ne 0 ]; then
    printf 'Usage: sh adb-reconnect.sh [--tcpip | --doctor]\n' >&2
    exit 1
fi

mdns_endpoints() {
    # Validate untrusted mDNS fields before passing them to adb. Keep loopback first.
    # Flatten newlines so Android toybox awk does not fail on -v arguments.
    addrs=$(printf '%s' "$1" | tr '\r\n\t' '   ')
    LC_ALL=C awk -v addresses="$addrs" -v report="${2:-}" '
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
            if (ipv4(ip)) own[ip] = 1
            else if (ipv6(ip)) own["[" ip "]"] = 1
        }
    }
    { sub(/\r$/, "") }
    NF == 3 && $1 ~ /^[A-Za-z0-9][A-Za-z0-9_.-]*$/ && $2 ~ /^_adb-tls-connect[.]_tcp[.]?$/ && valid_endpoint($3) {
        host = tolower($3)
        sub(/:[0-9]+$/, "", host)
        key = report == "count" ? host ":" (substr($3, length(host) + 2) + 0) : $3
        if (seen[key]++) next
        if (host ~ /^(127[.]|\[::1\]$)/) loopback[++local_count] = $3
        else if (host in own) remote[++remote_count] = $3
    }
    END {
        if (report == "count") { print local_count + remote_count + 0; exit }
        for (i = 1; i <= local_count && count < 3; i++) { print loopback[i]; count++ }
        for (i = 1; i <= remote_count && count < 3; i++) { print remote[i]; count++ }
    }'
}

ip_addresses() {
    timeout 2 ip -o addr show 2>/dev/null |
        awk '$3 ~ /^inet6?$/ {split($4, a, "/"); print a[1]}' || true
}

# Read the existing ADB server via Node (installed by bootstrap). The adb CLI
# can start or replace that server even when asked only to list devices.
adb_read() {
    node - "$@" 2>/dev/null <<'JS'
const requests = process.argv.slice(2);
let data = Buffer.alloc(0);
const port = Number(process.env.ANDROID_ADB_SERVER_PORT || 5037);
const send = () => {
    const request = requests.shift();
    socket.write(Buffer.byteLength(request).toString(16).padStart(4, "0") + request);
};
const socket = require("node:net").connect(port, "127.0.0.1", send);
socket.setTimeout(8000, () => socket.destroy());
socket.on("data", chunk => {
    data = Buffer.concat([data, chunk]);
    if (data.length > 262144) socket.destroy();
    else if (requests.length && data.length >= 4) {
        if (data.toString() !== "OKAY") return socket.destroy();
        data = Buffer.alloc(0);
        send();
    }
});
socket.on("end", () => {
    if (data.subarray(0, 4).toString() !== "OKAY") return;
    const payload = process.argv.length === 3 ? data.subarray(8) : data.subarray(4);
    if (process.argv.length !== 3 || payload.length === parseInt(data.subarray(4, 8), 16))
        process.stdout.write(payload);
});
JS
}

yesno() { if "$@"; then printf yes; else printf no; fi; }

doctor_report() {
    printf 'runtime.arch=%s\nruntime.kernel=%s\nalpine=%s\nproot_hint=%s\n' \
        "$(uname -m)" "$(uname -r)" "$(yesno test -f /etc/alpine-release)" \
        "$(yesno test -n "${PROOT_TMP_DIR:-}${PROOT_LOADER:-}")"
    version=unavailable
    if command -v adb >/dev/null 2>&1; then
        version=$(timeout 2 adb version 2>/dev/null | awk 'NR == 1 {print}')
    fi
    printf 'adb=%s\n' "${version:-version unknown}"
    state=$(adb_read host:devices | awk -v local="$local_adb" '$1 == local {print $2; exit}')
    details=
    case "$state" in
        device)
            details=$(adb_read "host:transport:$local_adb" 'shell:
                exec 2>/dev/null
                [ "$(id -u)" = 2000 ] || exit
                echo "adb.local=ready (uid=2000)"
                for key in build.version.release build.version.sdk product.cpu.abi product.manufacturer product.brand product.model; do
                    printf "ro.%s=%s\n" "$key" "$(getprop "ro.$key")"
                done
                list=$(dumpsys deviceidle whitelist) || list=
                for pkg in moe.shizuku.privileged.api com.foxdebug.acode; do
                    if printf "%s\n" "$list" | grep -E "^(user|system)," | cut -d, -f2 | grep -Fxq "$pkg"; then
                        doze=yes
                    elif [ -n "$list" ]; then doze=no
                    else doze=unknown; fi
                    op=$(cmd appops get "$pkg" RUN_ANY_IN_BACKGROUND |
                        sed -nE "s/^(Uid mode: )?RUN_ANY_IN_BACKGROUND: ([a-z_]+).*/\2/p; s/^Default mode: ([a-z_]+)$/default(\1)/p" |
                        head -n 1)
                    printf "%s.doze=%s\n%s.background=%s\n" "$pkg" "$doze" "$pkg" "${op:-unknown}"
                done
                if ps -A -o NAME | grep -qx shizuku_server; then echo shizuku=yes; else echo shizuku=no; fi
            ' || true)
            case "$details" in
                'adb.local=ready (uid=2000)'*) printf '%s\n' "$details" ;;
                *) state=unreachable; details= ;;
            esac ;;
        unauthorized|offline) ;;
        *) state=unreachable ;;
    esac
    [ "$state" = device ] || printf 'adb.local=%s\n' "$state"
    printf 'mdns.own=%s\n' "$(adb_read host:mdns:services | mdns_endpoints "$(ip_addresses)" count)"
    if [ -z "$details" ]; then
        printf 'shizuku=%s\n' "$(ps -o comm 2>/dev/null | grep -iq shizuku && echo yes || echo no)"
    fi
    dir="$HOME/.sovereign/shizuku"
    dex=missing
    if [ ! -L "$dir/rish_shizuku.dex" ] && [ -f "$dir/rish_shizuku.dex" ]; then
        case "$(stat -c %a "$dir/rish_shizuku.dex" 2>/dev/null || true)" in
            *[2367]??|*?[2367]?|*??[2367]) dex=writable ;;
            *[0145][0145][0145]) dex=read-only ;;
            *) dex=unknown ;;
        esac
    fi
    rish=no
    if [ ! -L "$dir/rish" ] && [ -f "$dir/rish" ] && [ -x "$dir/rish" ]; then rish=yes; fi
    printf 'rish.executable=%s\ndex.mode=%s (Android 14+ requires read-only)\napp_process=%s\n' \
        "$rish" "$dex" "$(yesno test -x /system/bin/app_process)"
    manufacturer=$(printf '%s\n' "$details" | awk -F= '/^ro.product.manufacturer=/ {print tolower($2)}')
    case "$manufacturer" in
        *vivo*|*iqoo*) tip='Enable Autostart and allow high background power use.' ;;
        *xiaomi*|*redmi*|*poco*) tip='Enable Background autostart and select No restrictions.' ;;
        *oppo*|*realme*|*oneplus*) tip='Enable Auto launch and Allow background activity.' ;;
        *samsung*) tip='Add both apps to Never auto sleeping apps.' ;;
        *google*) tip='On Pixel, set app battery usage to Unrestricted.' ;;
        *) tip='Allow background activity, disable battery optimization and enable autostart if offered.' ;;
    esac
    printf 'background.tip=%s\n' "$tip"
}

if [ "$doctor" = true ]; then
    doctor_report
    exit 0
fi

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
    promotion_note=''
    attempt=0
    delay=1
    while [ "$attempt" -lt 4 ]; do
        if shell_ready "$local_adb" || {
            timeout 8 adb connect "$local_adb" >/dev/null 2>&1 || true
            shell_ready "$local_adb"
        }; then
            report_adb adb-local "$local_adb"
            exit 0
        fi

        addresses=$(timeout 2 hostname -i 2>/dev/null; ip_addresses)
        endpoints=$(timeout 8 adb mdns services 2>/dev/null | mdns_endpoints "$addresses" || true)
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
        attempt=$((attempt + 1))
        [ "$attempt" -lt 4 ] || break
        sleep "$delay"
        delay=$((delay * 2))
    done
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
