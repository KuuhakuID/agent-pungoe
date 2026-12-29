export interface SymbolEntry {
  name: string;
  kind: "class" | "function" | "method" | "interface" | "type" | "const" | "enum";
  line: number;
  signature: string;
}

type Language = "javascript" | "python" | "kotlin" | "dart" | "go" | "rust";
type Kind = SymbolEntry["kind"];
type Rule = readonly [Kind, RegExp];

const LANGUAGES: Readonly<Record<string, Language>> = {
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "javascript",
  tsx: "javascript",
  mts: "javascript",
  cts: "javascript",
  py: "python",
  pyi: "python",
  kt: "kotlin",
  kts: "kotlin",
  dart: "dart",
  go: "go",
  rs: "rust",
};

const RULES: Readonly<Record<Language, readonly Rule[]>> = {
  javascript: [
    ["class", /^class\s+([\w$]+)/],
    ["interface", /^interface\s+([\w$]+)/],
    ["type", /^type\s+([\w$]+)/],
    ["enum", /^(?:const\s+)?enum\s+([\w$]+)/],
    ["function", /^(?:async\s+)?function\s*\*?\s*([\w$]+)\s*(?:[<(]|$)/],
    [
      "function",
      /^(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|(?:<[^>]+>\s*)?(?:[\w$]+|\([^)]*\))\s*(?::[^=]+)?=>)/,
    ],
    ["const", /^const\s+([\w$]+)/],
  ],
  python: [
    ["class", /^class\s+([\p{L}_][\p{L}\p{N}_]*)/u],
    ["function", /^(?:async\s+)?def\s+([\p{L}_][\p{L}\p{N}_]*)\s*(?:[[(]|$)/u],
    ["type", /^type\s+(\w+)/],
    ["const", /^([A-Z][A-Z_0-9]*)\s*(?::[^=]+)?=(?!=)/],
  ],
  kotlin: [
    ["enum", /^enum\s+class\s+(\w+)/],
    ["class", /^(?:class|object)\s+(\w+)/],
    ["interface", /^(?:fun\s+)?interface\s+(\w+)/],
    ["type", /^typealias\s+(\w+)/],
    ["function", /^fun\s+(?:<[^>]+>\s*)?(?:[\w.<>?, ]+\.)?(`[^`]+`|\w+)\s*\(/],
    ["const", /^const\s+val\s+(\w+)/],
  ],
  dart: [
    ["class", /^(?:class|mixin|extension(?:\s+type)?)\s+(\w+)/],
    ["enum", /^enum\s+(\w+)/],
    ["type", /^typedef\s+(?:[\w<>?]+\s+)?(\w+)\s*(?:[=<(]|$)/],
    ["const", /^(?:static\s+)?const\s+(?:[\w<>?]+\s+)?(\w+)\s*=/],
    [
      "function",
      /^(?:static\s+)?(?:[\w.]+(?:<[^;{}()]+>)?\??\s+)?(\w+)(?:<[^>]+>)?\s*\([^;]*?(?:\)\s*(?:(?:async|sync)\*?\s*)?(?:\{|=>)|$)/,
    ],
  ],
  go: [
    ["method", /^func\s*\([^)]*\)\s*(\w+)\s*\(/],
    ["function", /^func\s+(\w+)\s*(?:[[(]|$)/],
    ["class", /^type\s+(\w+)(?:\[[^\]]*\])?\s+struct\b/],
    ["interface", /^type\s+(\w+)(?:\[[^\]]*\])?\s+interface\b/],
    ["type", /^type\s+(\w+)/],
    ["const", /^const\s+(\w+)/],
  ],
  rust: [
    ["class", /^struct\s+(\w+)/],
    ["interface", /^trait\s+(\w+)/],
    ["enum", /^enum\s+(\w+)/],
    ["type", /^type\s+(\w+)/],
    ["function", /^(?:const\s+)?fn\s+(\w+)\s*(?:[<(]|$)/],
    ["const", /^(?:const|static(?:\s+mut)?)\s+(\w+)/],
  ],
};

const MODIFIERS: Partial<Record<Language, RegExp>> = {
  javascript: /^(?:(?:export|default|declare|abstract)\s+)*/,
  kotlin:
    /^(?:(?:public|private|protected|internal|open|abstract|sealed|data|value|annotation|override|actual|expect|suspend|inline|infix|operator|tailrec|external|final|reified)\s+)*/,
  dart: /^(?:(?:abstract|base|final|interface|sealed|augment)\s+)*/,
  rust: /^(?:(?:pub(?:\([^)]*\))?|async|unsafe|default|extern)\s+)*/,
};

const PYTHON_SPANS =
  /#[^\r\n]*|"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'/g;
const C_STYLE_SPANS =
  /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\[\s\S]|[^`\\])*(?:`|$)/g;
const JS_METHOD =
  /^(?:(?:public|private|protected|static|abstract|override|async|readonly|get|set)\s+)*\*?([#\w$]+)\??\s*(?:<[^>]+>\s*)?\(/;
const DART_MEMBER =
  /^(?:(?:external|static|covariant)\s+)*(?:[\w.]+(?:<[^;{}()]+>)?\??\s+)?(?:get\s+(\w+)|(?:set\s+)?(\w+)(?:<[^>]+>)?\s*\()/;
const CONTROL_WORD = /^(?:if|for|while|switch|catch|with|return|throw|assert)$/;

interface Scope {
  level: number;
  kind: "class" | "function";
  name?: string;
}

export function extractSymbols(path: string, content: string, maxSymbols = 200): SymbolEntry[] {
  const extension = /\.([a-z]+)$/i.exec(path)?.[1].toLowerCase();
  const language =
    extension && Object.prototype.hasOwnProperty.call(LANGUAGES, extension)
      ? LANGUAGES[extension]
      : undefined;
  const limit = Math.floor(maxSymbols);
  // Text files may contain tabs, line breaks, and form feeds.
  // oxlint-disable-next-line eslint/no-control-regex
  if (!language || !(limit > 0) || /[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(content)) return [];

  const lines = content.split(/\r\n?|\n/);
  const spans = language === "python" ? PYTHON_SPANS : C_STYLE_SPANS;
  const codeLines = content
    .replace(spans, (span) =>
      language === "kotlin" && span.startsWith("`") ? span : span.replace(/[^\r\n]/g, " "),
    )
    .split(/\r\n?|\n/);
  const entries: SymbolEntry[] = [];
  const scopes: Scope[] = [];
  let depth = 0;
  let pendingScope: Scope | undefined;
  for (let index = 0; index < lines.length && entries.length < limit; index++) {
    const codeLine = codeLines[index];
    if (!codeLine.trim()) continue;
    const declaration = codeLine.trim().replace(MODIFIERS[language] ?? /^/, "");
    const indentation = codeLine.match(/^[ \t]*/)?.[0].replace(/\t/g, "        ").length ?? 0;
    if (language === "python") {
      while (scopes.length && scopes[scopes.length - 1].level >= indentation) scopes.pop();
    } else if (pendingScope && declaration.startsWith("{")) {
      scopes.push(pendingScope);
    }

    const scope = scopes[scopes.length - 1];
    const inClass = scope?.kind === "class" && (language === "python" || scope.level === depth);
    let symbol =
      language === "dart" && depth > 0 && !inClass
        ? undefined
        : matchSymbol(declaration, language, inClass ? scope : undefined);
    if (symbol?.kind === "function" && inClass) symbol = { ...symbol, kind: "method" };
    if (symbol) entries.push({ ...symbol, line: index + 1, signature: lines[index].trim() });

    if (language === "python") {
      if (symbol?.kind === "class") scopes.push({ kind: "class", level: indentation });
      if (symbol?.kind === "function" || symbol?.kind === "method")
        scopes.push({ kind: "function", level: indentation });
      continue;
    }

    pendingScope = undefined;
    if (
      symbol?.kind === "class" ||
      symbol?.kind === "interface" ||
      symbol?.kind === "enum" ||
      (language === "rust" && /^impl\b/.test(declaration))
    ) {
      const owner: Scope = { kind: "class", level: depth + 1, name: symbol?.name };
      if (declaration.includes("{")) scopes.push(owner);
      else if (!declaration.endsWith(";")) pendingScope = owner;
    }
    for (const brace of codeLine.match(/[{}]/g) ?? []) {
      depth = brace === "{" ? depth + 1 : Math.max(0, depth - 1);
      while (scopes.length && scopes[scopes.length - 1].level > depth) scopes.pop();
    }
  }
  return entries;
}

function matchSymbol(
  line: string,
  language: Language,
  owner?: Scope,
): Pick<SymbolEntry, "name" | "kind"> | undefined {
  for (const [kind, pattern] of RULES[language]) {
    const name = pattern.exec(line)?.[1];
    if (name && !CONTROL_WORD.test(name)) return { name, kind };
  }
  if (language === "javascript" && owner) {
    const name = JS_METHOD.exec(line)?.[1];
    if (name && !CONTROL_WORD.test(name)) return { name, kind: "method" };
  }
  if (language === "dart" && owner) {
    const constructor = /^(?:(?:const|factory)\s+)?(\w+)(?:\.(\w+))?\s*\(/.exec(line);
    if (constructor && constructor[1] === owner.name) {
      return {
        name: constructor[2] ? `${constructor[1]}.${constructor[2]}` : constructor[1],
        kind: "method",
      };
    }
    const member = DART_MEMBER.exec(line);
    const name = member?.[1] ?? member?.[2];
    if (name && !CONTROL_WORD.test(name)) return { name, kind: "method" };
  }
  return undefined;
}

export function formatSymbolOutline(entries: readonly SymbolEntry[]): string {
  return entries.map(({ kind, line, signature }) => `${line} ${kind} ${signature}`).join("\n");
}
