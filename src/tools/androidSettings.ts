export type AndroidSettingPreset = Readonly<{
  id: string;
  namespace: "global" | "secure" | "system";
  key: string;
  allowedValues: readonly string[];
  description: string;
}>;

const ANIMATION_VALUES = Object.freeze(["0", "0.5", "1", "1.5", "2", "5", "10"]);

export const SAFE_SETTINGS_PRESETS: readonly AndroidSettingPreset[] = Object.freeze(
  (
    [
      {
        id: "animator_duration_scale",
        namespace: "global",
        key: "animator_duration_scale",
        allowedValues: ANIMATION_VALUES,
        description: "Scale Android animator durations.",
      },
      {
        id: "transition_animation_scale",
        namespace: "global",
        key: "transition_animation_scale",
        allowedValues: ANIMATION_VALUES,
        description: "Scale activity transition animations.",
      },
      {
        id: "window_animation_scale",
        namespace: "global",
        key: "window_animation_scale",
        allowedValues: ANIMATION_VALUES,
        description: "Scale window animations.",
      },
      {
        id: "stay_on_while_plugged_in",
        namespace: "global",
        key: "stay_on_while_plugged_in",
        allowedValues: Object.freeze(Array.from({ length: 16 }, (_, mask) => String(mask))),
        description: "Keep the screen awake for selected charger types using a bit mask.",
      },
      {
        id: "show_touches",
        namespace: "system",
        key: "show_touches",
        allowedValues: Object.freeze(["0", "1"]),
        description: "Show a marker at each touch point.",
      },
    ] satisfies AndroidSettingPreset[]
  ).map((preset) => Object.freeze(preset)),
);

export function buildSettingCommand(
  presetId: string,
  value: string,
  previousValue?: string,
): { command: string; restoreCommand: string | undefined; warning?: string } {
  const preset = SAFE_SETTINGS_PRESETS.find(({ id }) => id === presetId);
  if (!preset) throw new Error("Unknown Android setting preset.");
  if (!preset.allowedValues.includes(value))
    throw new Error("Value is outside the setting allowlist.");

  const target = `${preset.namespace} ${preset.key}`;
  const command = `settings put ${target} ${value}`;
  if (previousValue === undefined) {
    return {
      command,
      restoreCommand: undefined,
      warning: "Read the current setting to prepare a rollback.",
    };
  }
  if (previousValue === "null") return { command, restoreCommand: `settings delete ${target}` };

  // Android stores animation scales as floats, including values such as 1.0.
  const previous =
    preset.allowedValues === ANIMATION_VALUES && /^\d+(?:\.\d+)?$/.test(previousValue)
      ? previousValue.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "")
      : previousValue;
  if (!preset.allowedValues.includes(previous))
    throw new Error("Previous value is outside the setting allowlist.");
  return { command, restoreCommand: `settings put ${target} ${previousValue}` };
}
