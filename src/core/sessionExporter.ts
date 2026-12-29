import { redactSecrets } from "../platform/secretRedaction";

type TranscriptEntry = {
  role: string;
  content?: string | readonly { type: string; text?: string }[];
  summary?: string;
};
export type SessionExport = { title: string; messages: readonly TranscriptEntry[] };
export type ExportFormat = "markdown" | "json" | "html";

// Sharing has stricter privacy requirements than normal chat storage.
function forSharing(value: string) {
  return redactSecrets(value)
    .replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^/\s?#]+@/gi, "$1[REDACTED]@")
    .replace(/\b(?:set-cookie|cookie)\s*:[^\r\n]*/gi, "[REDACTED]")
    .replace(
      /\b(?:api[-_ ]?key|access[-_ ]?token|token|secret|password)[ \t]+(?:is[ \t]+)?[\w.~+/-][\w.~+/=-]*/gi,
      "[REDACTED]",
    )
    .replace(/\b(?:bearer|basic)\s+[\w.~+/=-]+/gi, "[REDACTED]")
    .replace(
      /(\b(?:[\w-]*(?:token|secret|password)|api[-_ ]?key|key|signature|cookie)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;]+)/gi,
      "$1[REDACTED]",
    )
    .replace(
      /\b(?:(?:sk-|gh[pousr]_|github_pat_|gsk_|xox[baprs]-|glpat-|npm_|AIza)[\w-]+|(?:AKIA|ASIA)[A-Z0-9]{16})/gi,
      "[REDACTED]",
    )
    .replace(/(?:[\da-f]{0,4}:){2,8}(?:(?:\d{1,3}\.){3}\d{1,3}|[\da-f]{0,4})/gi, (address) =>
      address.includes("::") || address.split(":").length >= (address.includes(".") ? 7 : 8)
        ? "[IP]"
        : address,
    )
    .replace(/(?:\d{1,3}\.){3}\d{1,3}/g, "[IP]");
}

function escapeHtml(text: string) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Only visible transcript text crosses the share boundary. Drop tool arguments,
 * hidden reasoning, image bytes, provider fields, signatures and session IDs. */
export function exportSession(session: SessionExport, format: ExportFormat): string {
  const title = forSharing(session.title);
  const messages = session.messages
    .map(({ role, content, summary }) => {
      const text =
        typeof content === "string"
          ? content
          : (content
              ?.filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("") ?? (role === "runNotice" ? "Stopped" : (summary ?? "")));
      return { role: forSharing(role), text: forSharing(text) };
    })
    .filter((message) => message.text);
  if (format === "json") return JSON.stringify({ title, messages }, null, 2);
  if (format === "markdown") {
    const heading = (text: string) =>
      text.replace(/[\r\n]+/g, " ").replace(/[\\`*_{}[\]<>#!|]/g, "\\$&");
    return [
      "# " + heading(title),
      ...messages.map(
        ({ role, text }) =>
          "## " + heading(role) + "\n\n" + text.replace(/\r\n?/g, "\n").replace(/^/gm, "    "),
      ),
    ].join("\n\n");
  }
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{margin:auto;padding:1rem;max-width:48rem;background:#101318;color:#f5f7fc;font:16px/1.5 system-ui;overflow-wrap:anywhere}article{background:#202631;border-radius:1rem;padding:1rem;margin:1rem 0}h2{margin:0;color:#a9ccff;font-size:1rem}pre{white-space:pre-wrap;font:inherit;margin-bottom:0}</style>
<body><h1>${escapeHtml(title)}</h1>${messages.map(({ role, text }) => `<article><h2>${escapeHtml(role)}</h2><pre>${escapeHtml(text)}</pre></article>`).join("")}</body></html>`;
}
