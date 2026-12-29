const actions = [
  ["file", "@file", "Mention file"],
  ["prompt", "/prompt", "Choose prompt"],
  ["stop", "Stop", "Stop generation"],
  ["retry", "Retry", "Retry last prompt"],
  ["model", "Model", "Choose model"],
  ["scroll", "Scroll ↓", "Scroll to latest message"],
] as const;

export type ThumbAction = (typeof actions)[number][0];

export function ThumbActionBar({
  onAction,
  disabled = [],
}: {
  onAction: (action: ThumbAction) => void;
  disabled?: readonly ThumbAction[];
}) {
  return (
    <nav class="thumb-actions" aria-label="Chat shortcuts">
      {actions.map(([action, text, label]) => (
        <button
          key={action}
          type="button"
          aria-label={label}
          disabled={disabled.includes(action)}
          onClick={() => onAction(action)}
        >
          {text}
        </button>
      ))}
    </nav>
  );
}
