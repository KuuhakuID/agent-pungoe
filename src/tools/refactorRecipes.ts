export function normalizeLf(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

const SPANS =
  /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|`(?:\\[\s\S]|[^`\\])*(?:`|$)/g;
const HEADER_IMPORT =
  /^import\s+(?:(?:(type)\s+)?([\w$*, \t]*\{[\w$\s,]*\}|[$\w*][\w$*, \t]*)\s+from\s+)?(["'])([^"'\r\n]+)\3[ \t]*;?[ \t]*(?=\r?\n|$)/;
const NAME = /^[$A-Z_a-z][$\w]*$/;

function maskJs(source: string): string {
  return source.replace(SPANS, (span) => span.replace(/[^\r\n]/g, " "));
}

/**
 * Sort named bindings and adjacent type-only imports in the import preamble.
 * Sorting value declarations is opt-in because evaluation order can be observable.
 */
export function sortJsImports(
  source: string,
  options: { sortValueImports?: boolean } = {},
): string {
  const parts: string[] = [];
  let group: { text: string; ending: string; module: string; typeOnly: boolean }[] = [];
  const flush = () => {
    const endings = group.map(({ ending }) => ending);
    parts.push(
      group
        .sort((a, b) => compare(a.module, b.module))
        .map(({ text }, index) => text + endings[index])
        .join(""),
    );
    group = [];
  };
  let offset = /^\uFEFF?(?:#![^\r\n]*(?:\r?\n|$))?/.exec(source)![0].length;
  parts.push(source.slice(0, offset));
  const preamble =
    /^(?:\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|["']use (?:strict|client|server)["'];?(?=\r?\n|$))+/;
  let attachedComment = false;
  while (offset < source.length) {
    const rest = source.slice(offset);
    const gap = preamble.exec(rest);
    if (gap) {
      flush();
      parts.push(gap[0]);
      offset += gap[0].length;
      attachedComment = /\/\/|\/\*/.test(gap[0]);
      continue;
    }
    const match = HEADER_IMPORT.exec(rest);
    if (!match) break;
    const ending = /^(?:\r?\n|$)/.exec(rest.slice(match[0].length))![0];
    const bindings = match[2]?.replace(/\{([^{}]+)\}/, (original, named: string) => {
      const items = named
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      if (
        items.length < 2 ||
        !items.every((item) => /^(?:type\s+)?[$\w]+(?:\s+as\s+[$\w]+)?$/.test(item))
      )
        return original;
      const sorted = [...items].sort(compare);
      // Preserve the original whitespace slots, including multiline layout and trailing comma.
      let index = 0;
      return `{${named.replace(/[^,\s](?:[^,]*[^,\s])?/g, () => sorted[index++])}}`;
    });
    const bindingStart = match[2] ? match[0].indexOf(match[2], "import".length) : 0;
    const text =
      bindings === undefined
        ? match[0]
        : match[0].slice(0, bindingStart) +
          bindings +
          match[0].slice(bindingStart + match[2].length);
    const typeOnly = Boolean(match[1]);
    const sortable =
      !attachedComment && Boolean(match[2]) && (typeOnly || options.sortValueImports);
    if (group.length && group[0].typeOnly !== typeOnly) flush();
    if (sortable) group.push({ text, ending, module: match[4], typeOnly });
    else {
      flush();
      parts.push(text + ending);
    }
    attachedComment = false;
    offset += match[0].length + ending.length;
  }
  flush();
  return parts.join("") + source.slice(offset);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Advisory candidates. Names found in any consumer count as used, including unrelated matches. */
export function reportUnusedExports(source: string, consumers: readonly string[]): string[] {
  const exports = new Set<string>();
  const code = maskJs(source);
  for (const [, name] of code.matchAll(
    /^\s*export\s+(?:(?:declare|async|abstract)\s+)*(?:class|const|let|var|function\s*\*?|interface|type|enum)\s+([$\w]+)/gm,
  ))
    exports.add(name);
  for (const [, names] of code.matchAll(/^\s*export\s+(?:type\s+)?\{([^}]+)\}/gm))
    for (const item of names.split(",")) {
      const name = item.trim().split(/\s+/).pop();
      if (name && NAME.test(name)) exports.add(name);
    }
  // The caller can supply a narrower consumer set for packages with public entry points.
  // For namespace, require, or dynamic imports, property access may be computed.
  if (
    consumers.some((text) =>
      /\bimport\s*\*|\b(?:import|require)\s*\(|\bexport\s*\*/.test(maskJs(text)),
    )
  )
    return [];
  const used = new Set(consumers.flatMap((text) => maskJs(text).match(/[$A-Z_a-z][$\w]*/g) ?? []));
  return [...exports].filter((name) => !used.has(name)).sort(compare);
}

export function scanCjsToEsm(
  source: string,
): { line: number; kind: "require" | "exports" | "dirname"; suggestion: string }[] {
  const matches = maskJs(source).matchAll(
    /\b(require\s*\(|module\s*\.\s*exports\b|exports\s*(?:\.|\[)|__dirname\b|__filename\b)/g,
  );
  return [...matches].map((match) => {
    const [value, token] = match;
    const start = match.index!;
    const line = normalizeLf(source.slice(0, start)).split("\n").length;
    if (value.startsWith("require"))
      return {
        line,
        kind: "require",
        suggestion:
          "Use a static import for an unconditional literal require. Review conditional and computed imports manually.",
      };
    if (token.startsWith("__"))
      return {
        line,
        kind: "dirname",
        suggestion: "Derive the module path from import.meta.url in the Node ESM runtime.",
      };
    return {
      line,
      kind: "exports",
      suggestion: "Choose named or default exports based on the existing CommonJS public API.",
    };
  });
}

const RESERVED = new Set(
  "arguments await break case catch class const continue debugger default delete do else enum eval export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield".split(
    " ",
  ),
);

/** Generate a helper and a call site for review. The selection and bindings are supplied by the caller. */
export function extractHelperStub(input: {
  name: string;
  parameters?: readonly string[];
  body: string;
  async?: boolean;
}): { declaration: string; call: string } {
  const parameters = input.parameters ?? [];
  if (
    [input.name, ...parameters].some((name) => !NAME.test(name) || RESERVED.has(name)) ||
    new Set(parameters).size !== parameters.length
  )
    throw new Error("Use valid, distinct helper parameter names.");
  const args = parameters.join(", ");
  // Preserve whitespace within the selection, including template literals.
  const body = normalizeLf(input.body);
  return {
    declaration: `${input.async ? "async " : ""}function ${input.name}(${args}) {\n${body}${body.endsWith("\n") || !body ? "" : "\n"}}\n`,
    call: `${input.async ? "await " : ""}${input.name}(${args})`,
  };
}
