export type ByokKey = Readonly<{ label: string; key: string }>;

/** Use ordinal labels in diagnostics. Caller-defined labels can contain secrets too. */
export function redactKeyPool(pool: readonly ByokKey[]) {
  return pool.map((_, index) => ({ label: `Key ${index + 1}` }));
}

const DEFAULT_COOLDOWN_MS = 60_000;

export class KeyRotation {
  readonly #pool: readonly ByokKey[];
  readonly #cooldownUntil = new Map<number, number>();
  #cursor = 0;

  constructor(pool: readonly ByokKey[]) {
    const seen = new Set<string>();
    this.#pool = pool.flatMap(({ label, key }) => {
      const trimmed = key.trim();
      if (!trimmed || seen.has(trimmed)) return [];
      seen.add(trimmed);
      return [{ label, key: trimmed }];
    });
  }

  /** Keys and caller labels are accessible through a method so they do not serialize with the lease. */
  next(now: number) {
    if (!Number.isFinite(now)) throw new Error("A valid key rotation time is required.");
    const size = this.#pool.length;
    for (let offset = 0; offset < size; offset++) {
      const index = (this.#cursor + offset) % size;
      if ((this.#cooldownUntil.get(index) ?? -Infinity) > now) continue;
      this.#cursor = (index + 1) % size;
      return {
        label: `Key ${index + 1}`,
        use: <T>(send: (key: string, label: string) => T): T => {
          const { key, label } = this.#pool[index];
          return send(key, label);
        },
        onQuota: (reportedAt: number, cooldownMs = DEFAULT_COOLDOWN_MS) => {
          if (!Number.isFinite(reportedAt))
            throw new Error("A valid quota event time is required.");
          const until =
            reportedAt +
            (Number.isFinite(cooldownMs) && cooldownMs > 0 ? cooldownMs : DEFAULT_COOLDOWN_MS);
          this.#cooldownUntil.set(
            index,
            Math.max(this.#cooldownUntil.get(index) ?? -Infinity, until),
          );
        },
      };
    }
    return undefined;
  }

  toJSON() {
    return redactKeyPool(this.#pool);
  }
}
