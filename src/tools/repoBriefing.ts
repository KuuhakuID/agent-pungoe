import { redactSecrets } from "../platform/secretRedaction";
import { extractSymbols } from "./symbolOutline";

type WorkspaceFile = { path: string; content?: string };

function manifest(value?: string): Record<string, unknown> {
  try {
    const parsed: unknown = value ? JSON.parse(value) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
  } catch {
    // A briefing is still useful for a workspace with a partially edited manifest.
  }
  return {};
}

function label(value: string): string {
  return redactSecrets(value)
    .replace(/[\r\n\x60]/g, " ")
    .trim()
    .slice(0, 160);
}

const PRIVATE_PATH =
  /(?:^|\/)(?:\.git|node_modules|dist|build|coverage|\.commandcode)(?:\/|$)|(?:^|\/)(?:\.env(?:\.|$)|[^/]+\.(?:pem|key)$)/i;

/** Build the Markdown body for ARCHITECTURE.md from a bounded workspace snapshot. */
export function generateRepoBriefing(input: {
  files: readonly WorkspaceFile[];
  packageJson?: string;
  manifestJson?: string;
}): string {
  const files = [
    ...new Map(
      input.files
        .map((file) => ({ ...file, path: file.path.replace(/\\/g, "/").replace(/^\.\//, "") }))
        .filter(
          ({ path }) =>
            path &&
            !path.startsWith("/") &&
            !/^[A-Z]:/i.test(path) &&
            !path.split("/").includes("..") &&
            !PRIVATE_PATH.test(path),
        )
        .map((file) => [file.path, file]),
    ).values(),
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const read = (path: string) => files.find((file) => file.path === path)?.content;
  const pkg = manifest(input.packageJson ?? read("package.json"));
  const plugin = manifest(input.manifestJson ?? read("plugin.json"));
  const lines = ["# Architecture", "", "## Project"];
  const facts = [
    ["Package", pkg.name],
    ["Version", pkg.version ?? plugin.version],
    ["Plugin", plugin.id],
    ["Entry", pkg.main ?? plugin.main],
    ["Module type", pkg.type],
  ] as const;
  for (const [name, value] of facts)
    if (typeof value === "string" && value.trim()) lines.push(`- ${name} · \`${label(value)}\``);
  if (lines.length === 3) lines.push("No package or plugin metadata available.");
  const commands =
    pkg.scripts && typeof pkg.scripts === "object" && !Array.isArray(pkg.scripts)
      ? Object.keys(pkg.scripts).sort().slice(0, 10)
      : [];
  if (commands.length)
    lines.push(
      `- Package scripts · ${commands.map((command) => "`" + label(command) + "`").join(", ")}`,
    );
  lines.push("", "## Workspace");
  const groups = new Map<string, number>();
  for (const { path } of files) {
    const top = /^([^/]+)\//.exec(path)?.[1];
    const key = top ? `${top}/` : path;
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  for (const [path, count] of [...groups].slice(0, 24))
    lines.push(`- \`${label(path)}\`${path.endsWith("/") ? ` · ${count} files` : ""}`);
  if (!groups.size) lines.push("No workspace files supplied.");
  if (groups.size > 24) lines.push(`- … ${groups.size - 24} more entries`);
  const outlines: string[] = [];
  for (const file of files) {
    if (
      !file.content ||
      /(?:^|\/)(?:tests?|__tests__)\/|\.(?:spec|test|d)\.[cm]?[jt]sx?$/.test(file.path)
    )
      continue;
    const symbols = extractSymbols(file.path, file.content.slice(0, 64_000), 20)
      .filter(({ kind }) => kind !== "method")
      .slice(0, 4);
    if (symbols.length)
      outlines.push(
        `- \`${label(file.path)}\` · ${symbols.map(({ kind, name, line }) => `${kind} \`${label(name)}\` (L${line})`).join(", ")}`,
      );
    if (outlines.length === 10) break;
  }
  if (outlines.length) lines.push("", "## Symbol outlines", ...outlines);
  return lines.join("\n") + "\n";
}
