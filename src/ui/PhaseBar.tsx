import { PHASES, transitionPhase, type Phase } from "../core/phaseMachine";

export function PhaseBar({
  phase,
  onChange,
}: {
  phase: Phase | null;
  onChange: (phase: Phase) => void;
}) {
  if (!phase) return null;
  const next = transitionPhase(phase, "advance") ?? phase;
  return (
    <div class="phase-bar" aria-label="Workflow phase">
      {PHASES.map((item) => (
        <span class="sovereign-chip" key={item} aria-current={item === phase ? "step" : undefined}>
          {item}
        </span>
      ))}
      <button
        type="button"
        class="sovereign-chip"
        onClick={() => onChange(next === phase ? "Plan" : next)}
      >
        {next === phase ? "Reset" : `Next: ${next}`}
      </button>
    </div>
  );
}
