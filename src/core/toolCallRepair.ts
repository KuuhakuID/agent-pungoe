/**
 * Tool-Call Repair Middleware (Command Code-style).
 *
 * Open-weight/local models often emit slightly broken tool arguments: trailing commas,
 * unclosed braces, XML/Hermes `<tool_call>` wrappers, numbers/booleans serialized as
 * strings, or a JSON string where an object was expected. This middleware runs in Pi's
 * `beforeTool` hook (which may replace `call.arguments`) and repairs what it safely can
 * before the tool executes. Valid payloads pass through untouched (same object identity
 * when nothing changed, so callers can cheaply detect "no repair").
 *
 * The repair is schema-aware only at the top level: it coerces primitive types using the
 * tool's declared parameter types when a schema is supplied.
 */

export type ToolSchemaHint = {
  /** Property name -> declared JSON type ("string" | "number" | "boolean" | "object" | "array"). */
  properties?: Record<string, string>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Remove trailing commas before `}` or `]` (one pass handles the common model mistakes). */
export function stripTrailingCommas(text: string): string {
  return text.replace(/,\s*([}\]])/g, "$1");
}

/** Close unbalanced `{`/`[` outside strings. Best-effort for truncated JSON. */
export function closeUnbalanced(text: string): string {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{" || ch === "[") stack.push(ch === "{" ? "}" : "]");
    else if (ch === "}" || ch === "]") {
      if (stack.length && stack[stack.length - 1] === ch) stack.pop();
    }
  }
  let out = text;
  if (inString) out += '"';
  while (stack.length) out += stack.pop();
  return out;
}

const unicodeTags = /[\u{E0000}-\u{E007F}]/gu;

/** Try to parse JSON, repairing trailing commas and truncation. Returns undefined on failure. */
export function parseLooseJson(text: string): unknown {
  const trimmed = text.replace(unicodeTags, "").trim();
  const attempts = [
    trimmed,
    stripTrailingCommas(trimmed),
    closeUnbalanced(stripTrailingCommas(trimmed)),
  ];
  for (const candidate of attempts) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // try next repair level
    }
  }
  // Extract the first balanced {...} span.
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(
        closeUnbalanced(stripTrailingCommas(trimmed.slice(start, end + 1))),
      ) as unknown;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Extract a JSON arguments object from an XML/Hermes-style tool call block, e.g.
 * `<tool_call>{"name":"read","arguments":{...}}</tool_call>` or
 * `<tool_call name="read">{...}</tool_call>`. Returns undefined when no block is found.
 */
export function extractXmlToolCall(text: string): Record<string, unknown> | undefined {
  text = text.replace(unicodeTags, "");
  const block = /<tool_call[^>]*>([\s\S]*?)<\/tool_call>/i.exec(text);
  if (!block) return undefined;
  const inner = block[1]!.trim();
  const parsed = parseLooseJson(inner);
  if (isRecord(parsed)) {
    // Hermes envelope: {name, arguments}
    if (isRecord(parsed.arguments)) return parsed.arguments;
    if (typeof parsed.arguments === "string") {
      const args = parseLooseJson(parsed.arguments);
      if (isRecord(args)) return args;
    }
    return parsed;
  }
  if (typeof parsed === "string") {
    const args = parseLooseJson(parsed);
    if (isRecord(args)) return args;
  }
  return undefined;
}

function coerceValue(value: unknown, type: string | undefined): unknown {
  if (type === undefined || value === undefined || value === null) return value;
  switch (type) {
    case "number": {
      if (typeof value === "number") return value;
      if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)))
        return Number(value);
      return value;
    }
    case "boolean": {
      if (typeof value === "boolean") return value;
      if (value === "true") return true;
      if (value === "false") return false;
      return value;
    }
    case "string": {
      if (typeof value === "string") return value;
      if (typeof value === "number" || typeof value === "boolean") return String(value);
      return value;
    }
    case "object": {
      if (typeof value === "string") {
        const parsed = parseLooseJson(value);
        if (isRecord(parsed)) return parsed;
      }
      return value;
    }
    case "array": {
      if (typeof value === "string") {
        const parsed = parseLooseJson(value);
        if (Array.isArray(parsed)) return parsed;
        if (parsed !== undefined) return [parsed];
        return value.trim() ? [value] : [];
      }
      return value;
    }
    default:
      return value;
  }
}

/** Coerce top-level primitive types per the schema hint; returns the same object when nothing changes (zero allocation on the hot path). */
export function coerceBySchema(
  args: Record<string, unknown>,
  schema: ToolSchemaHint | undefined,
): Record<string, unknown> {
  if (!schema?.properties) return args;
  let out: Record<string, unknown> | undefined;
  for (const [key, type] of Object.entries(schema.properties)) {
    if (!(key in args)) continue;
    const coerced = coerceValue(args[key], type);
    if (coerced !== args[key]) {
      out ??= { ...args };
      out[key] = coerced;
    }
  }
  return out ?? args;
}

/**
 * Repair one tool call's arguments. Input may be any shape the model produced:
 * - a proper object (possibly with wrong primitive types) -> coerced copy or same object
 * - a JSON string -> parsed (+ repaired) object
 * - an XML/Hermes `<tool_call>` string -> extracted arguments object
 * - anything else -> undefined (caller keeps the original arguments)
 */
export function repairToolArguments(
  args: unknown,
  schema?: ToolSchemaHint,
): Record<string, unknown> | undefined {
  if (isRecord(args)) return coerceBySchema(args, schema);
  if (typeof args === "string") {
    const fromXml = extractXmlToolCall(args);
    if (fromXml) return coerceBySchema(fromXml, schema);
    const parsed = parseLooseJson(args);
    if (isRecord(parsed)) return coerceBySchema(parsed, schema);
    return undefined;
  }
  return undefined;
}

/**
 * Build the `beforeTool` hook fragment: repairs `call.arguments` when the model sent a
 * string/XML/broken shape. `schemaFor(toolName)` optionally supplies declared param types.
 */
export function toolRepairHook(schemaFor: (toolName: string) => ToolSchemaHint | undefined): {
  beforeTool: (call: {
    name: string;
    arguments: Record<string, unknown>;
  }) => { arguments: Record<string, unknown> } | undefined;
} {
  return {
    beforeTool(call) {
      const repaired = repairToolArguments(call.arguments, schemaFor(call.name));
      if (repaired && repaired !== call.arguments) return { arguments: repaired };
      return undefined;
    },
  };
}
