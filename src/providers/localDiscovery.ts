import { sanitizeModelId } from "./customModels";

const ENDPOINTS = {
  ollama: { port: 11434, path: "/api/tags" },
  lmStudio: { port: 1234, path: "/v1/models" },
  llamaCpp: { port: 8080, path: "/v1/models" },
} as const;

export type LocalProvider = keyof typeof ENDPOINTS;
export type LocalDiscoveryConfig = {
  confirmed: boolean;
  /** A specific host selected by the user, never a subnet or a provider-supplied URL. */
  host: string;
  providers?: readonly LocalProvider[];
};

function checkedHost(host: string): string {
  if (host === "localhost") return "127.0.0.1";
  if (host === "::1" || host === "[::1]") return "[::1]";
  if (/^\[?(?:fc|fd)[0-9a-f]{2}:[0-9a-f:]+\]?$/i.test(host)) {
    const literal = host.startsWith("[") ? host : `[${host}]`;
    try {
      return new URL(`http://${literal}`).hostname;
    } catch {
      // Fall through to a generic rejection.
    }
  }
  const parts = host.split(".");
  if (
    parts.length === 4 &&
    parts.every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)
  ) {
    const [a, b] = parts.map(Number);
    if (a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))
      return host;
  }
  throw new Error("Use localhost or a literal loopback or private LAN IP address.");
}

export function buildLocalDiscoveryTargets(config: LocalDiscoveryConfig) {
  if (config.confirmed !== true) throw new Error("Confirm this local model discovery scan first.");
  const host = checkedHost(config.host);
  const providers = [...new Set(config.providers ?? (Object.keys(ENDPOINTS) as LocalProvider[]))];
  return providers.map((provider) => {
    if (!Object.prototype.hasOwnProperty.call(ENDPOINTS, provider))
      throw new Error("Unsupported local model server.");
    const { port, path } = ENDPOINTS[provider];
    const origin = `http://${host}:${port}`;
    return { provider, url: origin + path, baseUrl: origin + "/v1" };
  });
}

type DiscoveryTarget = ReturnType<typeof buildLocalDiscoveryTargets>[number];
export type LocalDiscoveryResult = DiscoveryTarget & {
  status: "available" | "unavailable";
  models: string[];
};

async function readModelList(provider: LocalProvider, response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Local model list is empty.");
  const decoder = new TextDecoder();
  let bytes = 0;
  let json = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 256_000) throw new Error("Local model list is too large.");
      json += decoder.decode(value, { stream: true });
    }
  } finally {
    // Also stop downloading if a response exceeds the size limit.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const payload = JSON.parse(json + decoder.decode());
  const rows = provider === "ollama" ? payload?.models : payload?.data;
  if (!Array.isArray(rows)) throw new Error("Invalid local model list.");
  const ids = new Set<string>();
  for (const row of rows) {
    const value = provider === "ollama" ? (row?.model ?? row?.name) : row?.id;
    const id = typeof value === "string" ? sanitizeModelId(value) : undefined;
    if (id) ids.add(id);
    if (ids.size >= 100) break;
  }
  return [...ids];
}

/** Use Web Fetch semantics. This GET carries no credentials and rejects every redirect. */
export async function scanLocalModels(
  config: LocalDiscoveryConfig,
  signal?: AbortSignal,
): Promise<LocalDiscoveryResult[]> {
  const targets = buildLocalDiscoveryTargets(config);
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(abort, 4_000);
  try {
    const results = await Promise.all(
      targets.map(async (target): Promise<LocalDiscoveryResult> => {
        try {
          if (controller.signal.aborted) throw new DOMException("Scan aborted", "AbortError");
          const response = await fetch(target.url, {
            method: "GET",
            mode: "cors",
            redirect: "error",
            credentials: "omit",
            cache: "no-store",
            referrerPolicy: "no-referrer",
            signal: controller.signal,
          });
          if (response.ok && !response.redirected)
            return {
              ...target,
              status: "available",
              models: await readModelList(target.provider, response),
            };
          void response.body?.cancel().catch(() => {});
        } catch {
          // Individual providers may be offline or inaccessible from this WebView.
        }
        return { ...target, status: "unavailable", models: [] };
      }),
    );
    if (signal?.aborted) throw new DOMException("Local model discovery aborted", "AbortError");
    return results;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}
