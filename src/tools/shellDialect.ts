export type ShellDialect = "sh" | "dash" | "toybox" | "bash";

export type DialectWarning = {
  code:
    | "double-brackets"
    | "export-function"
    | "arrays"
    | "grep-pcre"
    | "stat-format"
    | "sed-in-place"
    | "awk-multiline"
    | "source";
  message: string;
};

/** Advisory checks for common shell commands and utility flags. */
export function lintShellCommand(command: string, dialect: ShellDialect): DialectWarning[] {
  const warnings = new Map<DialectWarning["code"], DialectWarning>();
  const warn = (code: DialectWarning["code"], message: string) =>
    warnings.set(code, { code, message });
  const check = ([name, ...args]: string[]) => {
    if (!name) return;
    const utility = name.split("/").pop();
    const options = args.slice(0, args.includes("--") ? args.indexOf("--") : args.length);
    const flag = (letter: string) =>
      options.some((arg) => /^-[A-Za-z]+$/.test(arg) && arg.includes(letter));
    if (dialect !== "bash") {
      if (name === "[[") warn("double-brackets", "Use [ … ] or test in portable shell scripts.");
      if (name === "export" && flag("f")) warn("export-function", "export -f requires Bash.");
      if (name === "declare" && flag("a"))
        warn("arrays", "Bash arrays are unavailable in portable shell scripts.");
      if (name === "source" && (dialect === "sh" || dialect === "dash"))
        warn("source", "Use . file to load a script in POSIX sh or dash.");
      if (utility === "grep" && (flag("P") || options.includes("--perl-regexp")))
        warn(
          "grep-pcre",
          "grep -P requires a PCRE-enabled grep. Check the device utility or use grep -E.",
        );
    }
    if (
      utility === "stat" &&
      (dialect === "toybox" || dialect === "dash") &&
      options.some((arg) => arg.startsWith("-c"))
    )
      warn("stat-format", "Verify stat -c format specifiers against the installed stat utility.");
    if (utility === "sed" && options.some((arg) => /^-i(?:[^-]|$)|^--in-place(?:=|$)/.test(arg)))
      warn(
        "sed-in-place",
        "sed -i varies by platform. Write to a temporary file for POSIX portability.",
      );
    if (
      dialect === "toybox" &&
      utility === "awk" &&
      options.some(
        (arg, index) =>
          (arg === "-v" && /\n/.test(options[index + 1] ?? "")) ||
          (/^-v\w+=/.test(arg) && arg.includes("\n")),
      )
    ) {
      warn(
        "awk-multiline",
        "Multiline awk -v values can crash Android 14 Toybox awk. Pass the text on stdin.",
      );
    }
  };

  // Keep quotes and escapes together so words in comments and string arguments stay inert.
  let words: string[] = [];
  for (const [word] of command.matchAll(
    /(?:^|[ \t])#[^\r\n]*|[\r\n;|&()]|(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s;|&()'"\\])+/g,
  )) {
    if (word.trimStart().startsWith("#")) continue;
    if (/^[\r\n;|&()]$/.test(word)) {
      if (word === "(" && dialect !== "bash" && /^\w+=$/.test(words.join(" ")))
        warn("arrays", "Bash arrays are unavailable in portable shell scripts.");
      check(words);
      words = [];
      continue;
    }
    if (!words.length && /^(?:if|then|elif|else|while|until|do|!|command|toybox)$/.test(word))
      continue;
    if (!words.length && /^\w+=.+/s.test(word)) continue;
    words.push(word);
  }
  check(words);
  return [...warnings.values()];
}
