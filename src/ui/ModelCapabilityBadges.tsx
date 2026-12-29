export type ModelCapabilities = {
  vision?: boolean;
  tools?: boolean;
  reasoning?: boolean;
  stream?: boolean;
  contextWindow?: number;
  free?: boolean;
};

export function ModelCapabilityBadges({
  vision,
  tools,
  reasoning,
  stream,
  contextWindow,
  free,
}: ModelCapabilities) {
  const labels = [
    vision && "Vision",
    tools && "Tools",
    reasoning && "Reasoning",
    stream && "Stream",
    contextWindow &&
      Number.isFinite(contextWindow) &&
      contextWindow > 0 &&
      `Context ${contextWindow >= 1_000 ? Math.round(contextWindow / 1_000) + "k" : contextWindow}`,
    free && "Free tier",
  ].filter((label): label is string => typeof label === "string");
  if (!labels.length) return null;
  return (
    <span
      aria-label="Model capabilities"
      style="display:flex;flex-wrap:wrap;gap:3px;margin-top:3px"
    >
      {labels.map((label) => (
        <span
          key={label}
          style="border:1px solid currentColor;border-radius:4px;padding:0 4px;font-size:10px;color:var(--muted)"
        >
          {label}
        </span>
      ))}
    </span>
  );
}
