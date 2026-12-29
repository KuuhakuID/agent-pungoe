/**
 * Sidecar i18n (#106): English default + natural Bahasa Indonesia pack.
 *
 * - `t(key, params?)` resolves dot-path keys from the active locale, falls back to `en`
 *   for missing keys, then to the key itself, and interpolates `{name}` / `{{name}}`.
 * - `loadLocalePack(code, loader)` lets community PRs register additional packs lazily
 *   without growing the default bundle. `dist/locales/<code>.json` is emitted by esbuild
 *   so future packs can be fetched on demand.
 */
import en from "./locales/en.json";
import id from "./locales/id.json";

export type LocaleLeaf = string;
export type LocalePack = { [key: string]: LocaleLeaf | LocalePack };
export type LocaleParams = Record<string, string | number>;
export type LocaleLoader = () =>
  | LocalePack
  | string
  | unknown
  | Promise<LocalePack | string | unknown>;

export const DEFAULT_LOCALE = "en";
export const SUPPORTED_LOCALES = ["en", "id"] as const;
export type BuiltinLocaleCode = (typeof SUPPORTED_LOCALES)[number];
export const supportedLocales = SUPPORTED_LOCALES;

export const BUILTIN_LOCALES: Record<BuiltinLocaleCode, LocalePack> = {
  en: en as LocalePack,
  id: id as LocalePack,
};
export const localePacks = BUILTIN_LOCALES;

const packs = new Map<string, LocalePack>();
for (const [code, pack] of Object.entries(BUILTIN_LOCALES)) {
  packs.set(code, pack);
}

let activeLocale: string = DEFAULT_LOCALE;

export function normalizeLocaleCode(code: string): string {
  if (typeof code !== "string") throw new Error("Locale code must be text.");
  const normalized = code.trim().toLowerCase().replace(/_/g, "-");
  if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(normalized)) {
    throw new Error(`Invalid locale code "${code}".`);
  }
  return normalized;
}

function baseLocaleCode(code: string): string {
  return code.split("-")[0] ?? code;
}

export type LocaleValidation = {
  valid: boolean;
  ok: boolean;
  errors: string[];
};

export function validateLocalePack(pack: unknown, prefix = ""): LocaleValidation {
  const errors: string[] = [];
  if (!pack || typeof pack !== "object" || Array.isArray(pack)) {
    return { valid: false, ok: false, errors: ["Locale pack must be a JSON object."] };
  }
  const entries = Object.entries(pack as Record<string, unknown>);
  if (!entries.length && !prefix) {
    return { valid: false, ok: false, errors: ["Locale pack is empty."] };
  }
  for (const [key, value] of entries) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (!key.trim()) {
      errors.push("Locale keys must not be empty.");
      continue;
    }
    if (typeof value === "string") continue;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const nested = validateLocalePack(value, path);
      errors.push(...nested.errors);
      continue;
    }
    errors.push(`Locale value "${path}" must be a string or object.`);
  }
  return { valid: errors.length === 0, ok: errors.length === 0, errors };
}

function parsePackInput(input: unknown): LocalePack {
  const raw = typeof input === "string" ? (JSON.parse(input) as unknown) : input;
  const validation = validateLocalePack(raw);
  if (!validation.valid) {
    throw new Error(`Invalid locale pack: ${validation.errors.join(" ")}`);
  }
  return raw as LocalePack;
}

function deepMerge(base: LocalePack, override: LocalePack): LocalePack {
  const out: LocalePack = {};
  for (const [key, value] of Object.entries(base)) {
    out[key] = value && typeof value === "object" ? deepMerge(value as LocalePack, {}) : value;
  }
  for (const [key, value] of Object.entries(override)) {
    const existing = out[key];
    if (typeof value === "string") {
      out[key] = value;
    } else if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      existing &&
      typeof existing === "object"
    ) {
      out[key] = deepMerge(existing as LocalePack, value as LocalePack);
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      out[key] = value as LocalePack;
    }
  }
  return out;
}

export function flattenLocalePack(pack: LocalePack, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(pack)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") out[path] = value;
    else if (value && typeof value === "object") {
      Object.assign(out, flattenLocalePack(value as LocalePack, path));
    }
  }
  return out;
}

export function missingLocaleKeys(
  pack: unknown,
  fallback: LocalePack = BUILTIN_LOCALES.en,
): string[] {
  const validation = validateLocalePack(pack);
  if (!validation.valid) return Object.keys(flattenLocalePack(fallback));
  const present = flattenLocalePack(pack as LocalePack);
  return Object.keys(flattenLocalePack(fallback)).filter((key) => typeof present[key] !== "string");
}

export function registerLocalePack(code: string, pack: LocalePack | string): LocalePack {
  const normalized = normalizeLocaleCode(code);
  const parsed = parsePackInput(pack);
  const merged = deepMerge(BUILTIN_LOCALES.en, parsed);
  packs.set(normalized, merged);
  if (normalized === baseLocaleCode(normalized)) {
    // Keep an existing regional alias in sync when its base pack is replaced.
    for (const existing of packs.keys()) {
      if (existing !== normalized && baseLocaleCode(existing) === normalized) {
        packs.set(existing, deepMerge(merged, {}));
      }
    }
  }
  return merged;
}

/**
 * Load and register a locale pack from an injected loader (e.g. fetch of a JSON file or
 * dynamic `import()`). Returns the merged pack with English fallback keys included.
 */
export async function loadLocalePack(code: string, loader: LocaleLoader): Promise<LocalePack> {
  const normalized = normalizeLocaleCode(code);
  if (typeof loader !== "function") throw new Error("Locale loader must be a function.");
  const raw = await loader();
  return registerLocalePack(normalized, raw as LocalePack | string);
}

function resolveLocaleCode(code: string): string {
  const normalized = normalizeLocaleCode(code);
  if (packs.has(normalized)) return normalized;
  const base = baseLocaleCode(normalized);
  if (packs.has(base)) return base;
  return DEFAULT_LOCALE;
}

/** Switch the active locale. Unknown codes fall back to English until a pack is loaded. */
export function setLocale(code: string): string {
  const resolved = resolveLocaleCode(code);
  activeLocale = resolved;
  return activeLocale;
}

export function getLocale(): string {
  return activeLocale;
}

export function getLocalePack(code: string = activeLocale): LocalePack {
  return packs.get(resolveLocaleCode(code)) ?? BUILTIN_LOCALES.en;
}

export function availableLocales(): string[] {
  return [...packs.keys()].sort();
}

function lookup(pack: LocalePack | undefined, key: string): string | undefined {
  if (!pack || typeof key !== "string" || !key) return undefined;
  const direct = (pack as Record<string, unknown>)[key];
  if (typeof direct === "string") return direct;
  let cursor: unknown = pack;
  for (const part of key.split(".")) {
    if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return typeof cursor === "string" ? cursor : undefined;
}

export function interpolateLocale(template: string, params?: LocaleParams): string {
  if (!params) return template;
  return template.replace(
    /\{\{\s*([\w.-]+)\s*\}\}|\{([\w.-]+)\}/g,
    (match, doubleName: string | undefined, singleName: string | undefined) => {
      const name = doubleName ?? singleName ?? "";
      const value = params[name];
      return value === undefined || value === null ? match : String(value);
    },
  );
}

/**
 * Translate `key` using the active locale, falling back to English and finally the key
 * itself. `params` interpolates `{name}` and `{{name}}` placeholders.
 */
export function t(key: string, params?: LocaleParams): string {
  const resolved =
    lookup(packs.get(activeLocale), key) ??
    lookup(BUILTIN_LOCALES.en, key) ??
    lookup(packs.get(DEFAULT_LOCALE), key);
  if (resolved === undefined) return key;
  return interpolateLocale(resolved, params);
}

/** Alias for callers that prefer `translate`. */
export const translate = t;

/** Reset locale and drop custom packs (used by tests/settings resets). */
export function resetLocaleRegistry(): void {
  packs.clear();
  for (const [code, pack] of Object.entries(BUILTIN_LOCALES)) packs.set(code, pack);
  activeLocale = DEFAULT_LOCALE;
}
