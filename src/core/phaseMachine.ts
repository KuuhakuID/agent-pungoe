export const PHASES = ["Plan", "Execute", "Verify"] as const;
export type Phase = (typeof PHASES)[number];
export type PhaseEvent = "toggle" | "advance" | "reset";

export function transitionPhase(phase: Phase | null, event: PhaseEvent): Phase | null {
  if (event === "toggle") return phase ? null : "Plan";
  if (!phase) return null;
  if (event === "reset") return "Plan";
  return PHASES[PHASES.indexOf(phase) + 1] ?? phase;
}
