import { assertPublicHttpUrl } from "../tools/web/ssrf";
import { redactSecrets } from "./secretRedaction";

type Decision = "allowed" | "lan-allowed" | "blocked" | "lan-enabled" | "lan-disabled";
export type EgressEntry = Readonly<{ at: number; decision: Decision; host?: string }>;

const RFC1918 = /^(?:10\.\d{1,3}\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)\d{1,3}\.\d{1,3}$/;
const V4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const RESERVED_HOST = /(?:^|\.)(?:localhost|localdomain|local|internal|lan|home|arpa|onion)$/i;
const NON_PUBLIC_V4 =
  /^(?:192\.0\.(?:0|2)\.|192\.88\.99\.|198\.(?:18|19)\.|198\.51\.100\.|203\.0\.113\.|(?:22[4-9]|23\d|24\d|25[0-5])\.)/;
const SAFE_V6 = /^(?!2001:(?:0|db8|10|20):|2002:)[23][\da-f]{3}:/i;

function validateTarget(url: URL, lanUnlock: boolean): boolean {
  const host = url.hostname.replace(/^\[|\]$|\.$/g, "");
  if (lanUnlock && RFC1918.test(host)) return true;
  assertPublicHttpUrl(url.href);
  if (
    (host.includes(":") && !SAFE_V6.test(host)) ||
    (!host.includes(":") && (!host.includes(".") || RESERVED_HOST.test(host))) ||
    (V4.test(host) && NON_PUBLIC_V4.test(host))
  )
    throw new Error("Outbound destination is blocked.");
  return false;
}

/** One bounded ledger per session. Call check for every destination, including redirect hops. */
export class EgressAudit {
  #entries: (EgressEntry | undefined)[];
  #cursor = 0;
  #count = 0;
  #lanUnlocked = false;
  #requireResolvedAddresses: boolean;
  #now: () => number;

  constructor(
    options: {
      capacity?: number;
      lanUnlock?: boolean;
      now?: () => number;
      /** Fail closed when a transport omits resolved IPs (DNS-pinning transports). */
      requireResolvedAddresses?: boolean;
    } = {},
  ) {
    const capacity = options.capacity ?? 128;
    if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 4096)
      throw new Error("Invalid egress audit capacity.");
    this.#entries = Array.from({ length: capacity });
    this.#now = options.now ?? Date.now;
    this.#requireResolvedAddresses = options.requireResolvedAddresses === true;
    if (options.lanUnlock) this.setLanUnlock(true);
  }

  setLanUnlock(enabled: boolean): void {
    if (enabled === this.#lanUnlocked) return;
    this.#lanUnlocked = enabled;
    this.#record(enabled ? "lan-enabled" : "lan-disabled");
  }

  /**
   * Validate an HTTP URL and, when supplied by the transport, all resolved IPs.
   * The transport must pin its connection to a checked IP for DNS rebinding protection.
   */
  check(value: string, resolvedAddresses?: readonly string[]): URL {
    let url: URL;
    let lan: boolean;
    try {
      url = assertPublicHttpUrl(value, { allowPrivate: true });
      lan = validateTarget(url, this.#lanUnlocked);
      if (resolvedAddresses && !resolvedAddresses.length) throw new Error();
      if (this.#requireResolvedAddresses && !resolvedAddresses) throw new Error();
      for (const address of resolvedAddresses ?? []) {
        if (!/^(?:\d{1,3}(?:\.\d{1,3}){3}|[a-f\d:.]*:[a-f\d:.]+)$/i.test(address))
          throw new Error();
        const literal = address.includes(":") ? `[${address}]` : address;
        const resolved = assertPublicHttpUrl(`https://${literal}`, { allowPrivate: true });
        lan = validateTarget(resolved, this.#lanUnlocked) || lan;
      }
    } catch {
      this.#record("blocked");
      throw new Error("Outbound destination is blocked.");
    }
    const host = url.hostname.replace(/\.$/, "");
    this.#record(lan ? "lan-allowed" : "allowed", redactSecrets(host));
    return url;
  }

  snapshot(): readonly EgressEntry[] {
    const first = (this.#cursor - this.#count + this.#entries.length) % this.#entries.length;
    return Array.from(
      { length: this.#count },
      (_, i) => this.#entries[(first + i) % this.#entries.length]!,
    );
  }

  #record(decision: Decision, host?: string): void {
    this.#entries[this.#cursor] = Object.freeze({
      at: this.#now(),
      decision,
      ...(host ? { host } : {}),
    });
    this.#cursor = (this.#cursor + 1) % this.#entries.length;
    this.#count = Math.min(this.#count + 1, this.#entries.length);
  }
}
