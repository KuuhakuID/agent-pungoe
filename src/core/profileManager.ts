/**
 * Profile Manager: three strictly isolated credential spaces so an official
 * subscription/OAuth credential is never routed through a third-party proxy, and a
 * local endpoint never receives a cloud key.
 *
 * - `official`: built-in providers (openrouter, anthropic, openai, google, ...) with
 *   their own credentials.
 * - `proxy`: custom OpenAI-compatible endpoints (OpenRouter-style gateways, LiteLLM,
 *   CLIProxyAPI, personal gateways) — the plugin's `customEndpoints`.
 * - `local`: loopback/LAN endpoints (llama.cpp, Ollama, LM Studio) and keyless servers.
 *
 * Classification is by provider id / base URL, and `assertProfileAllows` rejects
 * cross-profile model selections when the operator has pinned a profile.
 */
import { BUILTIN_PROVIDER_IDS, isLoopbackUrl } from "../providers/customEndpoints";
import type { CustomEndpoint } from "../providers/customEndpoints";
import type { ProfileId, RoleModelRef } from "./sovereignSettings";

const BUILTIN_SET = new Set<string>(BUILTIN_PROVIDER_IDS);

/** Whether a provider id belongs to the official (built-in) space. */
export function isOfficialProvider(providerId: string): boolean {
  return BUILTIN_SET.has(providerId);
}

/** Whether a custom endpoint should be treated as local (loopback or LAN/private host). */
export function isLocalEndpoint(endpoint: Pick<CustomEndpoint, "baseUrl">): boolean {
  if (isLoopbackUrl(endpoint.baseUrl)) return true;
  try {
    const host = new URL(endpoint.baseUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return (
      host === "localhost" ||
      host.endsWith(".local") ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      host === "127.0.0.1" ||
      host === "::1"
    );
  } catch {
    return false;
  }
}

/** Classify a model reference into its profile space. */
export function profileOfRef(
  ref: RoleModelRef,
  customEndpoints: readonly CustomEndpoint[],
): ProfileId {
  if (isOfficialProvider(ref.providerId)) return "official";
  const endpoint = customEndpoints.find((item) => item.id === ref.providerId);
  if (endpoint) return isLocalEndpoint(endpoint) ? "local" : "proxy";
  // Unknown provider id: treat as proxy (custom), never official.
  return "proxy";
}

/**
 * Guard: throws when `ref` is outside the pinned `profile`. Used before applying a
 * role-model selection so a stray custom endpoint can never silently consume an
 * official-subscription model slot (or vice versa).
 */
export function assertProfileAllows(
  profile: ProfileId,
  ref: RoleModelRef,
  customEndpoints: readonly CustomEndpoint[],
): void {
  const actual = profileOfRef(ref, customEndpoints);
  if (actual !== profile) {
    throw new Error(
      `Model ${ref.providerId}/${ref.modelId} belongs to the “${actual}” profile, ` +
        `but the active profile is “${profile}”. Refusing to route across profiles.`,
    );
  }
}

/** Filter role-model refs down to those allowed by a pinned profile. */
export function filterRefsForProfile<T extends RoleModelRef>(
  profile: ProfileId,
  refs: readonly T[],
  customEndpoints: readonly CustomEndpoint[],
): T[] {
  return refs.filter((ref) => profileOfRef(ref, customEndpoints) === profile);
}
