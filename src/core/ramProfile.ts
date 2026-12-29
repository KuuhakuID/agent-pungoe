export type RamProfile = "low" | "balanced" | "ultra";

const budgets = {
  low: {
    domLogLines: 100,
    virtualOverscan: 3,
    cacheEntries: 16,
    quickJsPoolTtlMs: 15_000,
    optionalPacks: { diagrams: false, docs: false },
  },
  balanced: {
    domLogLines: 300,
    virtualOverscan: 6,
    cacheEntries: 64,
    quickJsPoolTtlMs: 60_000,
    optionalPacks: { diagrams: true, docs: false },
  },
  ultra: {
    domLogLines: 800,
    virtualOverscan: 12,
    cacheEntries: 128,
    quickJsPoolTtlMs: 120_000,
    optionalPacks: { diagrams: true, docs: true },
  },
} as const;

export function detectDeviceMemory(): number | undefined {
  try {
    const gb = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    if (gb && Number.isFinite(gb) && gb > 0) return gb;
  } catch {
    // Some WebViews restrict access to hardware hints.
  }
}

export function selectRamProfile(memory: number | RamProfile = detectDeviceMemory() ?? 4) {
  const profile =
    typeof memory === "string"
      ? memory
      : !Number.isFinite(memory) || memory <= 0
        ? "balanced"
        : memory <= 2
          ? "low"
          : memory >= 8
            ? "ultra"
            : "balanced";
  return { profile, ...budgets[profile] };
}
