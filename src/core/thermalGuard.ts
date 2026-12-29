import type { DumpsysBattery } from "../tools/dumpsysParser";

export type ThermalDecision = { allowHeavyWork: boolean; reason: string; suggestedDelayMs: number };

export function evaluateThermalGuard(
  battery: DumpsysBattery,
  thermalStatus?: number,
): ThermalDecision {
  const { temperatureC, level, scale = 100 } = battery;
  const percent =
    level !== undefined && level >= 0 && scale > 0 && level <= scale
      ? (level / scale) * 100
      : undefined;
  const charging = battery.status === 2 || battery.status === 5;
  const temperature = Number.isFinite(temperatureC) ? temperatureC : undefined;
  const status =
    Number.isInteger(thermalStatus) && thermalStatus! >= 0 && thermalStatus! <= 6
      ? thermalStatus
      : undefined;
  const pause = (reason: string, suggestedDelayMs: number): ThermalDecision => ({
    allowHeavyWork: false,
    reason,
    suggestedDelayMs,
  });
  if ((status ?? 0) >= 3) return pause("Android reports severe thermal throttling.", 60_000);
  if ((temperature ?? 0) >= 45) return pause("Battery temperature is at least 45 °C.", 60_000);
  if ((status ?? 0) >= 2 || (temperature ?? 0) >= 42)
    return pause("Thermal conditions are elevated.", 30_000);
  if (!charging && percent !== undefined && percent <= 15)
    return pause("Battery is at or below 15%.", 120_000);
  if (status === undefined && temperature === undefined)
    return pause("Thermal readings are unavailable.", 15_000);
  return {
    allowHeavyWork: true,
    reason: "Thermal readings permit heavy work.",
    suggestedDelayMs: 0,
  };
}
