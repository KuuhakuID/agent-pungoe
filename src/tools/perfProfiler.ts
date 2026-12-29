import { isValidPackageName } from "./deviceApp";
import { shellQuote } from "./scopedStorageBridge";

export type GfxInfoStats = {
  totalFrames?: number;
  jankyFrames?: number;
  jankPercent?: number;
  p50Ms?: number;
  p90Ms?: number;
  p95Ms?: number;
  p99Ms?: number;
};

export type MemInfoStats = {
  pssKb?: number;
  rssKb?: number;
  swapPssKb?: number;
};

export type PerfRunInput = {
  gfxinfo?: string;
  meminfo?: string;
  gfx?: GfxInfoStats;
  mem?: MemInfoStats;
};

export type PerfSnapshot = {
  gfx: GfxInfoStats;
  mem: MemInfoStats;
};

export type PerformanceThresholds = {
  /** Maximum allowed jank percentage increase (percentage points). */
  jankPercentDelta?: number;
  /** Maximum allowed p90 frame-time increase in milliseconds. */
  p90MsDelta?: number;
  /** Maximum allowed p95 frame-time increase in milliseconds. */
  p95MsDelta?: number;
  /** Maximum allowed p99 frame-time increase in milliseconds. */
  p99MsDelta?: number;
  /** Maximum allowed app PSS increase in kilobytes. */
  pssKbDelta?: number;
};

export const DEFAULT_PERF_THRESHOLDS = {
  jankPercentDelta: 1,
  p90MsDelta: 4,
  p95MsDelta: 4,
  p99MsDelta: 8,
  pssKbDelta: 16 * 1024,
} as const;

export type PerfDeltas = {
  totalFrames?: number;
  jankyFrames?: number;
  jankPercent?: number;
  p50Ms?: number;
  p90Ms?: number;
  p95Ms?: number;
  p99Ms?: number;
  pssKb?: number;
};

export type PerfVerdict = "improved" | "stable" | "regressed" | "inconclusive";

export type PerfComparison = {
  baseline: PerfSnapshot;
  candidate: PerfSnapshot;
  deltas: PerfDeltas;
  verdict: PerfVerdict;
  regressed: boolean;
  improved: boolean;
  reasons: string[];
};

const ADB_SERIAL = /^[A-Za-z0-9._:\-[\]]+$/;

function metricNumber(raw: string): number | undefined {
  const cleaned = raw.replace(/,/g, "").trim();
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) return undefined;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : undefined;
}

/** Parse `dumpsys gfxinfo <package>` summary counters and frame-time percentiles. */
export function parseGfxInfo(raw: string): GfxInfoStats {
  const text = String(raw ?? "");
  const stats: GfxInfoStats = {};
  const total = /^\s*Total frames rendered:\s*([\d,]+)/m.exec(text)?.[1];
  if (total !== undefined) {
    const value = metricNumber(total);
    if (value !== undefined) stats.totalFrames = Math.trunc(value);
  }
  const janky =
    /^\s*Janky frames(?!\s*\(legacy\))\s*:\s*([\d,]+)(?:\s*\(\s*([\d.]+)\s*%\s*\))?/m.exec(text);
  if (janky) {
    const frames = metricNumber(janky[1]);
    if (frames !== undefined) stats.jankyFrames = Math.trunc(frames);
    const explicitPercent = janky[2] === undefined ? undefined : metricNumber(janky[2]);
    if (explicitPercent !== undefined) stats.jankPercent = explicitPercent;
  }
  if (stats.jankPercent === undefined && stats.totalFrames && stats.jankyFrames !== undefined)
    stats.jankPercent = (stats.jankyFrames / stats.totalFrames) * 100;

  for (const match of text.matchAll(
    /^\s*(50|90|95|99)(?:st|nd|rd|th)\s+percentile:\s*([\d.]+)\s*ms\b/gm,
  )) {
    const value = metricNumber(match[2]);
    if (value === undefined) continue;
    switch (match[1]) {
      case "50":
        stats.p50Ms = value;
        break;
      case "90":
        stats.p90Ms = value;
        break;
      case "95":
        stats.p95Ms = value;
        break;
      case "99":
        stats.p99Ms = value;
        break;
    }
  }
  return stats;
}

/** Parse the app allocation totals from `dumpsys meminfo <package>`. */
export function parsePerfMemInfo(raw: string): MemInfoStats {
  const text = String(raw ?? "");
  const stats: MemInfoStats = {};
  const pss = /TOTAL PSS:\s*([\d,]+)/.exec(text)?.[1];
  if (pss !== undefined) {
    const value = metricNumber(pss);
    if (value !== undefined) stats.pssKb = Math.trunc(value);
  }
  const rss = /TOTAL RSS:\s*([\d,]+)/.exec(text)?.[1];
  if (rss !== undefined) {
    const value = metricNumber(rss);
    if (value !== undefined) stats.rssKb = Math.trunc(value);
  }
  const swap = /TOTAL SWAP PSS:\s*([\d,]+)/.exec(text)?.[1];
  if (swap !== undefined) {
    const value = metricNumber(swap);
    if (value !== undefined) stats.swapPssKb = Math.trunc(value);
  }
  return stats;
}

export function parsePerfRun(input: PerfRunInput): PerfSnapshot {
  return {
    gfx: input.gfx ?? parseGfxInfo(input.gfxinfo ?? ""),
    mem: input.mem ?? parsePerfMemInfo(input.meminfo ?? ""),
  };
}

function thresholdValue(value: unknown, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new Error(`${label} must be a nonnegative number.`);
  return value;
}

function resolveThresholds(
  thresholds: PerformanceThresholds | undefined,
): Required<PerformanceThresholds> {
  return {
    jankPercentDelta: thresholdValue(
      thresholds?.jankPercentDelta,
      DEFAULT_PERF_THRESHOLDS.jankPercentDelta,
      "jankPercentDelta",
    ),
    p90MsDelta: thresholdValue(
      thresholds?.p90MsDelta,
      DEFAULT_PERF_THRESHOLDS.p90MsDelta,
      "p90MsDelta",
    ),
    p95MsDelta: thresholdValue(
      thresholds?.p95MsDelta,
      DEFAULT_PERF_THRESHOLDS.p95MsDelta,
      "p95MsDelta",
    ),
    p99MsDelta: thresholdValue(
      thresholds?.p99MsDelta,
      DEFAULT_PERF_THRESHOLDS.p99MsDelta,
      "p99MsDelta",
    ),
    pssKbDelta: thresholdValue(
      thresholds?.pssKbDelta,
      DEFAULT_PERF_THRESHOLDS.pssKbDelta,
      "pssKbDelta",
    ),
  };
}

function difference(before?: number, after?: number): number | undefined {
  if (before === undefined || after === undefined) return undefined;
  return after - before;
}

function metricDelta(
  label: string,
  unit: string,
  delta: number | undefined,
  limit: number,
  reasons: string[],
  direction: { regressed: boolean; improved: boolean },
): void {
  if (delta === undefined || Math.abs(delta) <= limit) return;
  const formatted = `${delta > 0 ? "+" : ""}${Number(delta.toFixed(2))}${unit}`;
  if (delta > limit) {
    direction.regressed = true;
    reasons.push(`${label} regressed by ${formatted} (limit ${limit}${unit}).`);
  } else if (delta < -limit) {
    direction.improved = true;
    reasons.push(`${label} improved by ${formatted}.`);
  }
}

/** Compare baseline and candidate gfxinfo/meminfo runs and yield a regression verdict. */
export function comparePerfRuns(
  baselineInput: PerfRunInput,
  candidateInput: PerfRunInput,
  thresholds?: PerformanceThresholds,
): PerfComparison {
  const baseline = parsePerfRun(baselineInput);
  const candidate = parsePerfRun(candidateInput);
  const limits = resolveThresholds(thresholds);
  const deltas: PerfDeltas = {
    totalFrames: difference(baseline.gfx.totalFrames, candidate.gfx.totalFrames),
    jankyFrames: difference(baseline.gfx.jankyFrames, candidate.gfx.jankyFrames),
    jankPercent: difference(baseline.gfx.jankPercent, candidate.gfx.jankPercent),
    p50Ms: difference(baseline.gfx.p50Ms, candidate.gfx.p50Ms),
    p90Ms: difference(baseline.gfx.p90Ms, candidate.gfx.p90Ms),
    p95Ms: difference(baseline.gfx.p95Ms, candidate.gfx.p95Ms),
    p99Ms: difference(baseline.gfx.p99Ms, candidate.gfx.p99Ms),
    pssKb: difference(baseline.mem.pssKb, candidate.mem.pssKb),
  };
  const direction = { regressed: false, improved: false };
  const reasons: string[] = [];
  metricDelta("Jank", "%", deltas.jankPercent, limits.jankPercentDelta, reasons, direction);
  metricDelta("P90 frame time", "ms", deltas.p90Ms, limits.p90MsDelta, reasons, direction);
  metricDelta("P95 frame time", "ms", deltas.p95Ms, limits.p95MsDelta, reasons, direction);
  metricDelta("P99 frame time", "ms", deltas.p99Ms, limits.p99MsDelta, reasons, direction);
  metricDelta("PSS", "KB", deltas.pssKb, limits.pssKbDelta, reasons, direction);

  const comparable = [
    deltas.jankPercent,
    deltas.p90Ms,
    deltas.p95Ms,
    deltas.p99Ms,
    deltas.pssKb,
  ].filter((value) => value !== undefined).length;
  const verdict: PerfVerdict =
    comparable === 0
      ? "inconclusive"
      : direction.regressed
        ? "regressed"
        : direction.improved
          ? "improved"
          : "stable";
  return {
    baseline,
    candidate,
    deltas,
    verdict,
    regressed: verdict === "regressed",
    improved: verdict === "improved",
    reasons,
  };
}

export function formatPerfComparison(comparison: PerfComparison): string {
  const { baseline, candidate, deltas } = comparison;
  const lines = [`Performance verdict: ${comparison.verdict}`];
  if (baseline.gfx.jankPercent !== undefined || candidate.gfx.jankPercent !== undefined)
    lines.push(
      `Jank: ${baseline.gfx.jankPercent ?? "?"}% -> ${candidate.gfx.jankPercent ?? "?"}% (${deltas.jankPercent === undefined ? "?" : Number(deltas.jankPercent.toFixed(2))})`,
    );
  if (baseline.gfx.p95Ms !== undefined || candidate.gfx.p95Ms !== undefined)
    lines.push(
      `P95 frame: ${baseline.gfx.p95Ms ?? "?"}ms -> ${candidate.gfx.p95Ms ?? "?"}ms (${deltas.p95Ms === undefined ? "?" : Number(deltas.p95Ms.toFixed(2))})`,
    );
  if (baseline.mem.pssKb !== undefined || candidate.mem.pssKb !== undefined)
    lines.push(
      `PSS: ${baseline.mem.pssKb ?? "?"}KB -> ${candidate.mem.pssKb ?? "?"}KB (${deltas.pssKb ?? "?"}KB)`,
    );
  for (const reason of comparison.reasons) lines.push(`- ${reason}`);
  return lines.join("\n");
}

function validatedAdbSerial(serial: string): string {
  if (typeof serial !== "string" || !serial || serial !== serial.trim() || !ADB_SERIAL.test(serial))
    throw new Error("Use a valid ADB device serial without whitespace.");
  return serial;
}

function validatedPackage(packageName: string): string {
  if (!isValidPackageName(packageName)) throw new Error("Use a valid Android package name.");
  return packageName;
}

/** Build a safe `dumpsys gfxinfo` capture command for a device and package. */
export function buildGfxInfoCommand(serial: string, packageName: string): string {
  const remote = `dumpsys gfxinfo ${validatedPackage(packageName)}`;
  return `adb -s ${shellQuote(validatedAdbSerial(serial))} shell ${shellQuote(remote)}`;
}

/** Build a safe `dumpsys meminfo` capture command for a device and package. */
export function buildMemInfoCommand(serial: string, packageName: string): string {
  const remote = `dumpsys meminfo ${validatedPackage(packageName)}`;
  return `adb -s ${shellQuote(validatedAdbSerial(serial))} shell ${shellQuote(remote)}`;
}
