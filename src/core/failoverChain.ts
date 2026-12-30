export interface FailoverCandidate {
  providerId: string;
  modelId: string;
  free?: boolean;
  priority?: number;
}

export type FailoverState = Readonly<
  Record<
    string,
    Readonly<{
      failures: number;
      cooldownUntilMs: number;
      reason: string;
    }>
  >
>;

const DEFAULT_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 15 * 60_000;

function candidateKey({ providerId, modelId }: FailoverCandidate): string {
  return JSON.stringify([providerId, modelId]);
}

export function createFailoverState(): FailoverState {
  return {};
}

export function recordFailure(
  state: FailoverState,
  candidate: FailoverCandidate,
  reason: string,
  nowMs = Date.now(),
  cooldownMs = DEFAULT_COOLDOWN_MS,
): FailoverState {
  const key = candidateKey(candidate);
  const previous = state[key];
  const failures = (previous?.failures ?? 0) + 1;
  const base = Number.isFinite(cooldownMs) ? Math.max(0, cooldownMs) : DEFAULT_COOLDOWN_MS;
  const delay = base === 0 ? 0 : Math.min(MAX_COOLDOWN_MS, base * 2 ** (failures - 1));
  return {
    ...state,
    [key]: {
      failures,
      cooldownUntilMs: Math.max(previous?.cooldownUntilMs ?? -Infinity, nowMs + delay),
      reason,
    },
  };
}

export function recordSuccess(state: FailoverState, candidate: FailoverCandidate): FailoverState {
  const key = candidateKey(candidate);
  if (!state[key]) return state;
  const next = { ...state };
  delete next[key];
  return next;
}

export function isCoolingDown(
  state: FailoverState,
  candidate: FailoverCandidate,
  nowMs = Date.now(),
): boolean {
  return (state[candidateKey(candidate)]?.cooldownUntilMs ?? -Infinity) > nowMs;
}

/** Prefer free candidates, then higher priority. Preserve input order for ties. */
export function pickNextCandidate(
  candidates: readonly FailoverCandidate[],
  state: FailoverState,
  exclude?: FailoverCandidate | readonly FailoverCandidate[],
  nowMs = Date.now(),
): FailoverCandidate | undefined {
  const excluded = new Set((exclude === undefined ? [] : [exclude].flat()).map(candidateKey));
  let best: FailoverCandidate | undefined;
  for (const candidate of candidates) {
    if (excluded.has(candidateKey(candidate)) || isCoolingDown(state, candidate, nowMs)) continue;
    if (
      !best ||
      Number(!!candidate.free) > Number(!!best.free) ||
      (!!candidate.free === !!best.free && priority(candidate) > priority(best))
    ) {
      best = candidate;
    }
  }
  return best;
}

function priority(candidate: FailoverCandidate): number {
  return Number.isFinite(candidate.priority) ? (candidate.priority ?? 0) : 0;
}

/**
 * Build an ordered failover chain: active and free candidates first, then (only when paid
 * fallback is explicitly allowed) non-free BYOK candidates. Duplicate candidates are skipped.
 */
export function buildFailoverChain(
  active: FailoverCandidate | readonly FailoverCandidate[] | undefined,
  configuredByok: readonly FailoverCandidate[] = [],
  allowPaidFallback = false,
): FailoverCandidate[] {
  const activeList: readonly FailoverCandidate[] =
    active === undefined
      ? []
      : Array.isArray(active)
        ? (active as readonly FailoverCandidate[])
        : [active as FailoverCandidate];
  const byokList = Array.isArray(configuredByok) ? configuredByok : [];
  const seen = new Set<string>();
  const chain: FailoverCandidate[] = [];
  const push = (candidate: FailoverCandidate | undefined) => {
    if (!candidate) return;
    const key = candidateKey(candidate);
    if (seen.has(key)) return;
    seen.add(key);
    chain.push(candidate);
  };
  for (const candidate of activeList) push(candidate);
  for (const candidate of byokList) {
    if (candidate.free === true) push(candidate);
  }
  if (allowPaidFallback === true) {
    for (const candidate of byokList) {
      if (candidate.free !== true) push(candidate);
    }
  }
  return chain;
}
