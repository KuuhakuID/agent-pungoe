import { isValidPackageName } from "./deviceApp";
import { shellQuote } from "./scopedStorageBridge";

export type IntentMode = "start" | "broadcast";

export type IntentExtra =
  | { type: "string"; key: string; value: string }
  | { type: "int"; key: string; value: number }
  | { type: "bool"; key: string; value: boolean };

export type IntentExtraMap = Record<string, string | number | boolean>;

export type IntentCommandSpec = {
  mode?: IntentMode;
  serial?: string;
  action?: string;
  data?: string;
  component?: string;
  categories?: readonly string[];
  flags?: number | string;
  extras?: IntentExtra[] | IntentExtraMap;
  /** Only valid for `am start`; waits for the activity to launch. */
  wait?: boolean;
};

export type AmStartSpec = Omit<IntentCommandSpec, "mode">;
export type AmBroadcastSpec = Omit<IntentCommandSpec, "mode">;

const ADB_SERIAL = /^[A-Za-z0-9._:\-[\]]+$/;
const INTENT_TOKEN = /^[A-Za-z][A-Za-z0-9_.-]*$/;
const ACTIVITY_CLASS = /^\.?[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/;
const EXTRA_KEY = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const FLAG_HEX = /^0x[0-9a-fA-F]{1,8}$/;
const FLAG_DECIMAL = /^\d{1,10}$/;

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function assertSerial(serial: string): string {
  if (typeof serial !== "string" || !serial || serial !== serial.trim())
    throw new Error("Use a valid ADB device serial without whitespace.");
  if (!ADB_SERIAL.test(serial))
    throw new Error("Use a valid ADB device serial without shell characters.");
  return serial;
}

function assertIntentToken(value: unknown, label: string): string {
  if (typeof value !== "string" || !value || value.length > 256)
    throw new Error(`${label} must be a non-empty Android intent token.`);
  if (hasControlCharacters(value) || !INTENT_TOKEN.test(value))
    throw new Error(`${label} contains unsupported characters or shell operators.`);
  return value;
}

function assertComponent(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("Component must be package/activity.");
  if (hasControlCharacters(value) || value.split("/").length !== 2)
    throw new Error("Component must use the package/activity form.");
  const [packageName, activity] = value.split("/");
  if (!isValidPackageName(packageName) || !ACTIVITY_CLASS.test(activity))
    throw new Error("Component must use a valid package and activity class.");
  return value;
}

function assertIntentData(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 4096)
    throw new Error("Intent data must be a non-empty URI.");
  if (hasControlCharacters(value) || /\s/.test(value))
    throw new Error("Intent data cannot contain whitespace or control characters.");
  if (!URI_SCHEME.test(value))
    throw new Error("Intent data must be an absolute URI with a scheme.");
  try {
    new URL(value);
  } catch {
    throw new Error("Intent data is not a valid URI.");
  }
  return value;
}

function assertExtraKey(value: unknown): string {
  if (typeof value !== "string" || !EXTRA_KEY.test(value))
    throw new Error(
      "Intent extra keys must start with a letter or underscore and use safe characters.",
    );
  return value;
}

function normalizeFlags(value: unknown): string {
  let parsed: number;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff)
      throw new Error("Intent flags must be an unsigned 32-bit integer.");
    parsed = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 12 || (!FLAG_HEX.test(trimmed) && !FLAG_DECIMAL.test(trimmed)))
      throw new Error("Intent flags must be a decimal or hexadecimal 32-bit integer.");
    parsed = FLAG_HEX.test(trimmed)
      ? Number.parseInt(trimmed.slice(2), 16)
      : Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 0xffff_ffff)
      throw new Error("Intent flags must be an unsigned 32-bit integer.");
  } else {
    throw new Error("Intent flags must be a decimal or hexadecimal 32-bit integer.");
  }
  return `0x${parsed.toString(16)}`;
}

type NormalizedExtra = { flag: "--es" | "--ei" | "--ez"; key: string; value: string };

function normalizeExtraEntry(type: unknown, key: unknown, value: unknown): NormalizedExtra {
  const safeKey = assertExtraKey(key);
  if (type === "string" || type === "--es") {
    if (typeof value !== "string")
      throw new Error(`String intent extra "${safeKey}" requires a string value.`);
    if (hasControlCharacters(value))
      throw new Error(`String intent extra "${safeKey}" contains control characters.`);
    return { flag: "--es", key: safeKey, value };
  }
  if (type === "int" || type === "--ei") {
    if (typeof value !== "number" || !Number.isSafeInteger(value))
      throw new Error(`Integer intent extra "${safeKey}" requires a whole number.`);
    return { flag: "--ei", key: safeKey, value: String(value) };
  }
  if (type === "bool" || type === "--ez") {
    if (typeof value !== "boolean")
      throw new Error(`Boolean intent extra "${safeKey}" requires true or false.`);
    return { flag: "--ez", key: safeKey, value: value ? "true" : "false" };
  }
  throw new Error("Intent extra type must be string, int, or bool.");
}

function normalizeExtras(extras: IntentCommandSpec["extras"]): NormalizedExtra[] {
  if (extras === undefined) return [];
  const normalized: NormalizedExtra[] = [];
  const keys = new Set<string>();
  const add = (item: NormalizedExtra) => {
    if (keys.has(item.key)) throw new Error(`Duplicate intent extra key: ${item.key}`);
    keys.add(item.key);
    normalized.push(item);
  };
  if (Array.isArray(extras)) {
    for (const extra of extras) {
      if (!extra || typeof extra !== "object") throw new Error("Invalid intent extra entry.");
      add(normalizeExtraEntry(extra.type, extra.key, extra.value));
    }
    return normalized;
  }
  if (typeof extras !== "object" || extras === null)
    throw new Error("Intent extras must be an array or a key/value object.");
  for (const [key, value] of Object.entries(extras)) {
    if (typeof value === "string") add(normalizeExtraEntry("string", key, value));
    else if (typeof value === "number") add(normalizeExtraEntry("int", key, value));
    else if (typeof value === "boolean") add(normalizeExtraEntry("bool", key, value));
    else throw new Error(`Intent extra "${key}" must be a string, integer, or boolean.`);
  }
  return normalized;
}

/** Build a shell-safe `am start` or `am broadcast` command (optionally scoped to an ADB serial). */
export function buildIntentCommand(spec: IntentCommandSpec): string {
  if (!spec || typeof spec !== "object") throw new Error("Intent command spec is required.");
  const mode = spec.mode ?? "start";
  if (mode !== "start" && mode !== "broadcast")
    throw new Error("Intent mode must be start or broadcast.");
  if (spec.wait !== undefined && typeof spec.wait !== "boolean")
    throw new Error("wait must be a boolean.");
  if (mode === "broadcast" && spec.wait === true)
    throw new Error("wait is only supported by am start.");

  const action = spec.action === undefined ? undefined : assertIntentToken(spec.action, "Action");
  const component = spec.component === undefined ? undefined : assertComponent(spec.component);
  if (!action && !component)
    throw new Error("Provide an intent action or component for am start/broadcast.");
  const data = spec.data === undefined ? undefined : assertIntentData(spec.data);

  const categories: string[] = [];
  if (spec.categories !== undefined) {
    if (!Array.isArray(spec.categories))
      throw new Error("Intent categories must be an array of category tokens.");
    for (const category of spec.categories)
      categories.push(assertIntentToken(category, "Category"));
  }
  const flags = spec.flags === undefined ? undefined : normalizeFlags(spec.flags);
  const extras = normalizeExtras(spec.extras);

  const remoteArgs: string[] = ["am", mode];
  if (mode === "start" && spec.wait === true) remoteArgs.push("-W");
  if (action) remoteArgs.push("-a", shellQuote(action));
  if (data) remoteArgs.push("-d", shellQuote(data));
  if (component) remoteArgs.push("-n", shellQuote(component));
  for (const category of categories) remoteArgs.push("-c", shellQuote(category));
  if (flags) remoteArgs.push("-f", flags);
  for (const extra of extras) {
    const value = extra.flag === "--es" ? shellQuote(extra.value) : extra.value;
    remoteArgs.push(extra.flag, shellQuote(extra.key), value);
  }

  const remote = remoteArgs.join(" ");
  const target =
    spec.serial === undefined ? "adb" : `adb -s ${shellQuote(assertSerial(spec.serial))}`;
  return `${target} shell ${shellQuote(remote)}`;
}

export function buildAmStartCommand(spec: AmStartSpec = {}): string {
  return buildIntentCommand({ ...spec, mode: "start" });
}

export function buildAmBroadcastCommand(spec: AmBroadcastSpec): string {
  return buildIntentCommand({ ...spec, mode: "broadcast" });
}
