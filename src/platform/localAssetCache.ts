import { selectRamProfile } from "../core/ramProfile";
import { redactSecrets } from "./secretRedaction";

type Entry = { text: string; etag?: string; expires: number };

function isPublic(text: string) {
  return (
    redactSecrets(text) === text &&
    !/(?:https?:\/\/[^/\s?#]+@|\b(?:bearer|basic)\s+\S+|\b(?:key|signature|cookie|authorization|[\w-]*(?:token|secret|password))["']?\s*[:=]\s*\S+)/i.test(
      text,
    )
  );
}

/** Only public catalogs, docs and schemas. Cache the body and validator in memory. */
export class LocalAssetCache {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly ttlMs = 300_000,
    private readonly maxEntries: number = selectRamProfile().cacheEntries,
    private readonly request: typeof fetch = fetch,
  ) {
    if (!Number.isFinite(ttlMs) || ttlMs < 0 || !Number.isSafeInteger(maxEntries) || maxEntries < 1)
      throw new RangeError("Invalid cache limits");
  }

  async get(url: string): Promise<string> {
    const parsed = new URL(url);
    if (
      !/^https?:$/.test(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      !isPublic(decodeURIComponent(parsed.pathname))
    ) {
      throw new Error("Expected a public asset URL without credentials or query parameters");
    }
    const key = parsed.href;
    const previous = this.entries.get(key);
    if (previous && previous.expires > Date.now()) {
      this.remember(key, previous);
      return previous.text;
    }
    const request = this.request;
    const response = await request(key, {
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      headers: previous?.etag ? { "If-None-Match": previous.etag } : {},
    });
    const reused = response.status === 304 && previous?.etag;
    if (!reused && !response.ok) throw new Error(`Asset request failed (${response.status})`);
    const text = reused ? previous!.text : await response.text();
    const etag = response.headers.get("ETag") ?? (reused ? previous?.etag : undefined);
    const policy = response.headers.get("Cache-Control") ?? "";
    this.entries.delete(key);
    if (!/no-store|private/i.test(policy) && isPublic(text) && (!etag || isPublic(etag))) {
      const expires = Date.now() + (/no-cache/i.test(policy) ? 0 : this.ttlMs);
      this.remember(key, { text, etag, expires });
    }
    return text;
  }

  private remember(key: string, entry: Entry) {
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
  }
}
