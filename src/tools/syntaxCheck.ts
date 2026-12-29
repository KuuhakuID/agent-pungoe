import { lintShellCommand } from "./shellDialect";

export type SyntaxIssue = { line?: number; severity: "error" | "warning"; message: string };

export function validateFileSyntax(path: string, content: string): SyntaxIssue[] {
  if (/\.json$/i.test(path)) {
    try {
      JSON.parse(content);
      return [];
    } catch (error) {
      const details = error instanceof Error ? error.message : "";
      return [
        { line: estimateJsonLine(content, details), severity: "error", message: "Invalid JSON." },
      ];
    }
  }
  if (/\.(?:sh|bash)$/i.test(path)) return checkShell(path, content);
  if (/\.[cm]?[jt]s$/i.test(path)) {
    const issue = checkBrackets(content);
    return issue ? [issue] : [];
  }
  return [];
}

function estimateJsonLine(content: string, details: string): number {
  const line = /\bline (\d+) column \d+(?:\)| of the JSON data)?$/i.exec(details);
  if (line) return Number(line[1]);
  const position = /\bposition (\d+)$/i.exec(details);
  if (position) return lineAt(content, Number(position[1]));
  if (/^unexpected end/i.test(details)) return lineAt(content, content.length);

  // Some V8 errors give a source excerpt and the unexpected character instead of a position.
  const excerpt =
    /^Unexpected token '([\s\S])', (?:\.\.\.)?"([\s\S]*)"(?:\.\.\.)? is not valid JSON$/.exec(
      details,
    );
  if (!excerpt) return 1;
  const start = content.indexOf(excerpt[2]);
  return start < 0 ? 1 : lineAt(content, start + Math.max(0, excerpt[2].indexOf(excerpt[1])));
}

function lineAt(text: string, offset: number): number {
  return 1 + (text.slice(0, offset).match(/\r\n?|\n|\u2028|\u2029/g)?.length ?? 0);
}

function checkShell(path: string, content: string): SyntaxIssue[] {
  type Quote = { end: "'" | '"' | "`" | ")"; line: number; ansi?: boolean };
  const quotes: Quote[] = [];
  const heredocs: { delimiter: string; stripTabs: boolean }[] = [];
  let inHeredoc = false;
  let wordStart = true;
  const source = content
    .split(/\r?\n/)
    .map((line, row) => {
      if (inHeredoc) {
        const { delimiter, stripTabs } = heredocs[0];
        if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) heredocs.shift();
        inHeredoc = heredocs.length > 0;
        return "";
      }

      let continued = false;
      for (let i = 0; i < line.length; i++) {
        const char = line[i];
        const next = line[i + 1];
        const quote = quotes[quotes.length - 1];
        if (quote && char === quote.end) {
          quotes.pop();
          wordStart = false;
        } else if (quote?.end === "'" && !quote.ansi) {
          continue;
        } else if (char === "\\") {
          continued = next === undefined;
          i++;
          if (!continued) wordStart = false;
        } else if (quote?.ansi) {
          continue;
        } else if (char === "$" && next === "(") {
          quotes.push({ end: ")", line: row + 1 });
          i++;
          wordStart = true;
        } else if (char === "`" || (quote?.end !== '"' && (char === "'" || char === '"'))) {
          quotes.push({ end: char, line: row + 1, ansi: char === "'" && line[i - 1] === "$" });
        } else if (quote?.end === '"') {
          continue;
        } else if (char === "#" && wordStart) {
          break;
        } else if (char === "(" && quote?.end === ")") {
          quotes.push({ end: ")", line: row + 1 });
          wordStart = true;
        } else if (char === "<" && next === "<" && line[i - 1] !== "<") {
          const delimiter =
            /^<<(-)?[ \t]*(?:'([^']+)'|"([^"]+)"|\\?([\w.-]+))(?=$|[\s;|&()<>])/.exec(
              line.slice(i),
            );
          if (delimiter) {
            heredocs.push({
              delimiter: delimiter[2] ?? delimiter[3] ?? delimiter[4],
              stripTabs: Boolean(delimiter[1]),
            });
            i += delimiter[0].length - 1;
          }
        } else {
          wordStart = /[\s;|&()<>]/.test(char);
        }
      }
      if (!continued) {
        wordStart = true;
        inHeredoc = heredocs.length > 0;
      }
      return line;
    })
    .join("\n");

  const dialect =
    /\.bash$/i.test(path) || /^#![^\r\n]*\bbash(?:\s|$)/.test(content) ? "bash" : "sh";
  const issues: SyntaxIssue[] = lintShellCommand(source, dialect).map(({ message }) => ({
    severity: "warning",
    message,
  }));
  const unclosed = [...quotes].reverse().find(({ end }) => end !== ")");
  if (unclosed)
    issues.unshift({ line: unclosed.line, severity: "error", message: "Unbalanced shell quote." });
  return issues;
}

function checkBrackets(content: string): SyntaxIssue | undefined {
  const stack: { end: string; offset: number; control?: boolean }[] = [];
  const strings =
    /"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n\u2028\u2029])*"|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n\u2028\u2029])*'/y;
  const regexLiteral =
    /\/(?:\\[^\r\n\u2028\u2029]|\[(?:\\[^\r\n\u2028\u2029]|[^\]\\\r\n\u2028\u2029])*\]|[^/\\[\r\n\u2028\u2029])+\/[a-z]*/y;
  const tokens =
    /\/\/[^\r\n\u2028\u2029]*|\s+|[$_\p{ID_Start}][$\p{ID_Continue}]*|\d[\w.]*|\+\+|--|[^]/uy;
  const opening = new Map([
    ["(", ")"],
    ["[", "]"],
    ["{", "}"],
  ]);
  const issue = (offset: number, message: string): SyntaxIssue => ({
    line: lineAt(content, offset),
    severity: "error",
    message,
  });
  let previous = "";
  let expression = true;

  for (let i = 0; i < content.length;) {
    const char = content[i];
    const next = content[i + 1];
    const top = stack[stack.length - 1];
    if (top?.end === "`") {
      if (char === "`") {
        stack.pop();
        previous = char;
        expression = false;
      } else if (char === "$" && next === "{") {
        stack.push({ end: "}", offset: i });
        previous = "{";
        expression = true;
        i++;
      } else if (char === "\\") {
        i++;
      }
      i++;
      continue;
    }
    if ((char === "/" && next === "*") || (i === 0 && char === "#" && next === "!")) {
      if (char === "#") {
        i = content.indexOf("\n");
        if (i < 0) break;
      } else {
        const end = content.indexOf("*/", i + 2);
        if (end < 0) return issue(i, "Unterminated block comment.");
        i = end + 2;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      strings.lastIndex = i;
      if (!strings.test(content)) return issue(i, "Unterminated string.");
      i = strings.lastIndex;
      previous = char;
      expression = false;
      continue;
    }
    if (char === "/" && next !== "/" && expression) {
      regexLiteral.lastIndex = i;
      if (regexLiteral.test(content)) {
        i = regexLiteral.lastIndex;
        previous = char;
        expression = false;
        continue;
      }
    }

    tokens.lastIndex = i;
    const token = tokens.exec(content)![0];
    const offset = i;
    i = tokens.lastIndex;
    if (/^\s/.test(token) || token.startsWith("//")) continue;
    const end = opening.get(token);
    if (end || token === "`") {
      stack.push({
        end: end ?? token,
        offset,
        control: token === "(" && /^(?:if|while|for|with|switch|catch)$/.test(previous),
      });
      expression = true;
    } else if (/^[)\]}]$/.test(token)) {
      if (token !== top?.end) return issue(offset, `Unexpected closing bracket ${token}.`);
      stack.pop();
      expression = Boolean(top.control);
    } else {
      expression =
        /^(?:[=!:?,;~%^&|*+\-<>/]|case|delete|do|else|in|instanceof|of|return|throw|typeof|void|yield|await)$/.test(
          token,
        );
    }
    previous = token;
  }

  const unclosed = stack[stack.length - 1];
  if (unclosed)
    return issue(
      unclosed.offset,
      unclosed.end === "`"
        ? "Unterminated template literal."
        : `Missing closing bracket ${unclosed.end}.`,
    );
  return undefined;
}
