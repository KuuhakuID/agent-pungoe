const PRESETS = ["plan", "god", "audit", "device", "rollback", "craft-skill"];

export function PromptPackPicker({
  custom,
  onPick,
}: {
  custom: readonly string[];
  onPick: (prompt: string) => void;
}) {
  const names = [...new Set([...PRESETS, ...custom])];
  return (
    <div class="prompt-pack" aria-label="Prompt packs">
      {names.map((name) => (
        <button
          key={name}
          type="button"
          class="sovereign-chip"
          disabled={!custom.includes(name)}
          onClick={() => onPick(`/${name}`)}
        >
          /{name}
        </button>
      ))}
    </div>
  );
}
