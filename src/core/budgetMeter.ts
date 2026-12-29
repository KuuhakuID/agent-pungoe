type TokenKind = "input" | "output" | "cacheRead" | "cacheWrite" | "cacheWrite1h";
type Rates = Partial<Record<TokenKind, number>>;
export type BudgetUsage = Rates;

export type BudgetTotal = Readonly<{ tokens: number; usd: number }>;
const EMPTY: BudgetTotal = { tokens: 0, usd: 0 };
const KINDS: readonly TokenKind[] = ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"];

type Period = "session" | "daily" | "monthly";
const PERIODS = ["session", "daily", "monthly"] as const;
export type BudgetMeter = Readonly<{
  sessions: Readonly<Record<string, BudgetTotal>>;
  day: string;
  month: string;
  daily: BudgetTotal;
  monthly: BudgetTotal;
}>;
export type BudgetPolicy = {
  limits: Partial<Record<Period, Partial<BudgetTotal>>>;
  warningRatio?: number;
  hardStop?: boolean;
};

/** Pi reports input, read and write separately. cacheWrite1h is a subset of cacheWrite. */
export function estimateBudgetUsage(usage: BudgetUsage, usdPerMillion: Rates): BudgetTotal {
  const longWrite = usage.cacheWrite1h ?? 0;
  const shortWrite = (usage.cacheWrite ?? 0) - longWrite;
  const counts = { ...usage, cacheWrite: shortWrite, cacheWrite1h: longWrite };
  let tokens = 0;
  let cost = 0;
  for (const kind of KINDS) {
    const count = counts[kind] ?? 0;
    const rate =
      usdPerMillion[kind] ?? (kind === "cacheWrite1h" ? usdPerMillion.cacheWrite : 0) ?? 0;
    if (!Number.isSafeInteger(count) || count < 0 || !Number.isFinite(rate) || rate < 0)
      throw new Error("Token counts and price estimates must be non-negative.");
    tokens += count;
    cost += (count / 1_000_000) * rate;
  }
  return addBudget(EMPTY, { tokens, usd: cost });
}

function addBudget(a: BudgetTotal, b: BudgetTotal): BudgetTotal {
  const total = { tokens: a.tokens + b.tokens, usd: a.usd + b.usd };
  if (
    !Number.isSafeInteger(b.tokens) ||
    b.tokens < 0 ||
    !Number.isFinite(b.usd) ||
    b.usd < 0 ||
    !Number.isSafeInteger(total.tokens) ||
    !Number.isFinite(total.usd)
  )
    throw new Error("Invalid budget totals.");
  return total;
}

function windowFor(meter: BudgetMeter | undefined, sessionId: string, now: number) {
  if (!sessionId || !Number.isFinite(now) || now < 0 || now >= 253402300800000)
    throw new Error("A session id and UTC timestamp are required.");
  const day = new Date(now).toISOString().slice(0, 10);
  const month = day.slice(0, 7);
  if (meter && day < meter.day) throw new Error("Budget windows cannot move backwards.");
  const session =
    meter && Object.prototype.hasOwnProperty.call(meter.sessions, sessionId)
      ? meter.sessions[sessionId]
      : EMPTY;
  return {
    day,
    month,
    session,
    daily: meter?.day === day ? meter.daily : EMPTY,
    monthly: meter?.month === month ? meter.monthly : EMPTY,
  };
}

export function recordBudgetUsage(
  meter: BudgetMeter | undefined,
  sessionId: string,
  now: number,
  usage: BudgetTotal,
): BudgetMeter {
  const { day, month, session, daily, monthly } = windowFor(meter, sessionId, now);
  return {
    day,
    month,
    sessions: { ...meter?.sessions, [sessionId]: addBudget(session, usage) },
    daily: addBudget(daily, usage),
    monthly: addBudget(monthly, usage),
  };
}

/** Read current or projected usage without booking it. Limits include the stated amount. */
export function checkBudget(
  meter: BudgetMeter | undefined,
  sessionId: string,
  now: number,
  policy: BudgetPolicy,
  projected: BudgetTotal = EMPTY,
) {
  const current = windowFor(meter, sessionId, now);
  const warning = policy.warningRatio ?? 0.8;
  if (!(warning > 0 && warning <= 1)) throw new Error("Budget warning ratio must be in (0, 1].");
  const warnings: { period: Period; unit: keyof BudgetTotal; overLimit: boolean }[] = [];
  for (const period of PERIODS) {
    const next = addBudget(current[period], projected);
    for (const unit of ["tokens", "usd"] as const) {
      const limit = policy.limits[period]?.[unit];
      if (limit === undefined) continue;
      if (!Number.isFinite(limit) || limit < 0) throw new Error("Invalid budget limit.");
      const amount = next[unit];
      if (amount >= limit * warning) {
        const tolerance = unit === "usd" ? 4 * Number.EPSILON * Math.max(limit, amount) : 0;
        warnings.push({ period, unit, overLimit: amount - limit > tolerance });
      }
    }
  }
  return {
    warnings,
    softWarning: warnings.length > 0,
    hardStop: policy.hardStop === true && warnings.some(({ overLimit }) => overLimit),
  };
}
