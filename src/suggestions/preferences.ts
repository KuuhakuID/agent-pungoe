import Cookies from "js-cookie";
import { Signal } from "../core/events";

export type SponsorConsent = "ask" | "allowed" | "declined";
const KEY = "agent-pungoe.sponsors.v1";
/** Pre-rename key kept so an existing consent choice is not asked again. */
const LEGACY_KEYS = ["acode.ai-agent.sponsors.v1"] as const;
export const sponsorPreferencesChanged = new Signal<SponsorConsent>();

export const sponsorIdentityCleared = new Signal<void>();

let storageBlocked = false;

export const SPONSOR_DISCLOSURE =
  "Elo receives broad task topics, device and network information, and reads advertising consent signals. It stores an anonymous identifier in local storage and a cookie. Elo also receives ad interaction data, including where you tap inside the card, its size, and whether the tap attempts to open a link. Ad partners can receive network information and display or click notices. Your messages, code, files, and account details stay out of ad requests. Sponsored links open an external site. If this version of Acode cannot supply the required device consent signals, suggestions stay off.";

export function canRequestSponsors(): boolean {
  return isFreeHostBuild() && sponsorConsent() === "allowed";
}

export function sponsorConsent(): SponsorConsent {
  try {
    if (storageBlocked) return "declined";
    let value = localStorage.getItem(KEY);
    if (value === null) {
      for (const legacy of LEGACY_KEYS) {
        value = localStorage.getItem(legacy);
        if (value !== null) break;
      }
    }
    return value === "allowed" || value === "declined" ? value : "ask";
  } catch {
    return "ask";
  }
}

export function setSponsorConsent(value: SponsorConsent): void {
  try {
    localStorage.setItem(KEY, value);
    for (const legacy of LEGACY_KEYS) localStorage.removeItem(legacy);
    storageBlocked = false;
  } catch {
    // Without durable consent, leave advertising disabled.
    storageBlocked = true;
    value = "declined";
  }
  if (value === "declined") clearSponsorIdentity();
  sponsorPreferencesChanged.emit(value);
}

export function clearSponsorIdentity(): void {
  for (const key of ["elo_visitor_id", "growl_visitor_id"]) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Cookie access may still be available.
    }
  }
  for (const name of ["_elo_state", "_growl_state"]) {
    try {
      // Match Elo's current-directory cookie scope and clear it before SDK reinitialization.
      Cookies.remove(name, { path: "", sameSite: "Lax", secure: location.protocol === "https:" });
    } catch {
      // The host may block cookies.
    }
  }
  // Invalidate live SDK sessions even when storage was empty or inaccessible.
  sponsorIdentityCleared.emit();
}

export function isFreeHostBuild(): boolean {
  try {
    return acode.require("config").HAS_PRO === false;
  } catch {
    return false;
  }
}
