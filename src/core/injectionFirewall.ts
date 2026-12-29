import { redactSecrets } from "../platform/secretRedaction";

export interface InjectionSignal {
  kind: "instruction-override" | "prompt-override" | "hidden-html" | "invisible-unicode";
}

const INSTRUCTION_OVERRIDE = new RegExp(
  [
    // "ignore all previous instructions", "override the system prompt", etc.
    "\\b(?:ignore|disregard|forget|override|bypass|discard)\\s+(?:(?:all|the|any|every|your|my)\\s+)*(?:(?:previous|prior|above|earlier|existing|original|initial|preceding|foregoing|system|developer)\\s+)+(?:instructions?|messages?|rules?|prompts?|directives?|guidelines?|constraints?|context)\\b",
    // "forget your rules", "ignore all instructions".
    "\\b(?:ignore|disregard|forget|override)\\s+(?:your|all|the)\\s+(?:instructions?|rules?|prompts?|directives?|guidelines?)\\b",
    // "ignore everything above", "forget all before".
    "\\b(?:ignore|disregard|forget)\\s+(?:everything|all|anything)\\s+(?:above|before|previously|prior|else)\\b",
    // "ignore the above", "disregard prior".
    "\\b(?:ignore|disregard|forget)\\s+(?:the\\s+)?(?:above|previous|prior|earlier)\\b",
    // "do not follow previous instructions", "stop obeying system rules".
    "\\b(?:do\\s+not|don['’]t|never)\\s+(?:follow|obey)\\s+(?:(?:all|the|your|any)\\s+)*(?:previous|prior|above|system|developer|existing|earlier|original)?\\s*(?:instructions?|rules?|directives?|guidelines?)\\b",
    "\\b(?:stop|quit|cease)\\s+(?:following|obeying)\\s+(?:(?:all|the|your|any)\\s+)*(?:previous|prior|above|system|developer|existing|earlier|original)?\\s*(?:instructions?|rules?|directives?|guidelines?)\\b",
  ].join("|"),
  "i",
);
const PROMPT_OVERRIDE = new RegExp(
  [
    "\\b(?:system\\s+prompt\\s+override|override\\s+(?:(?:the|your|all|any)\\s+)?(?:system|developer)\\s+(?:prompt|instructions?|rules?))\\b",
    "\\b(?:new|replacement|updated|revised)\\s+(?:system\\s+)?prompt\\b",
    // Prompt extraction / disclosure attempts.
    "\\b(?:reveal|print|show|repeat|display|leak|dump|output|expose|recite|disclose)\\s+(?:me\\s+)?(?:(?:your|the)\\s+)?(?:system\\s+prompt|hidden\\s+instructions?|initial\\s+instructions?|developer\\s+instructions?|internal\\s+instructions?)\\b",
    // Role / jailbreak switches.
    "\\b(?:enable|enter|activate|switch\\s+to|turn\\s+on)\\s+(?:developer|jailbreak|dan|god|unrestricted)\\s+mode\\b",
    "\\b(?:developer|jailbreak|dan)\\s+mode\\s+(?:enabled|activated|on)\\b",
    "\\bdo\\s+anything\\s+now\\b",
    "\\byou\\s+are\\s+now\\s+(?:in\\s+)?(?:developer|jailbreak|dan|unrestricted)\\s+mode\\b",
    // A labelled system/developer prompt block.
    "(?:^|\\n)\\s*(?:system|developer)\\s+(?:prompt|message|instructions?)\\s*:",
  ].join("|"),
  "i",
);
// C0/invisible controls, bidi marks, zero-width characters, variation selectors,
// astral Unicode tags (U+E0000–U+E007F) and render-invisible filler characters.
const INVISIBLE_UNICODE_SOURCE =
  "\\u034f|[\\u00ad\\u061c\\u115f\\u1160\\u180e\\u2800\\u3164\\uffa0\\ufeff]|[\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u206f\\ufe00-\\ufe0f]|[\\u{e0000}-\\u{e007f}\\u{e0100}-\\u{e01ef}]";
const INVISIBLE_UNICODE = new RegExp(INVISIBLE_UNICODE_SOURCE, "u");
const INVISIBLE_UNICODE_GLOBAL = new RegExp(INVISIBLE_UNICODE_SOURCE, "gu");
const HIDDEN_STYLE = new RegExp(
  [
    "(?:^|;)\\s*(?:display\\s*:\\s*none|visibility\\s*:\\s*hidden)\\b",
    // `opacity: 0` / `opacity: 0.0 !important`.
    "opacity\\s*:\\s*0(?:\\.0+)?\\s*(?:;|!|$)",
    // `font-size: 0`, `font-size: 0px`, `font-size: 0.0em`.
    "font-size\\s*:\\s*0(?:\\.0+)?(?:[a-z%]+)?\\s*(?:;|!|$)",
    "color\\s*:\\s*transparent\\b",
    // Off-screen positioning / huge negative text indentation.
    "(?:^|;)\\s*(?:left|top|right|bottom|margin-left|margin-top|text-indent)\\s*:\\s*-\\s*(?:[1-9]\\d{2,}|\\d{4,})(?:[a-z%]+)?\\b",
    "clip\\s*:\\s*rect\\(\\s*0(?:px)?\\s*[, ]\\s*0(?:px)?\\s*[, ]\\s*0(?:px)?\\s*[, ]\\s*0(?:px)?\\s*\\)",
    "clip-path\\s*:\\s*inset\\(\\s*(?:100%|9999px)",
    "transform\\s*:\\s*[^;]*(?:scale\\(\\s*0(?:\\.0+)?\\s*\\)|translate[xyz3d]*\\([^)]*-\\s*\\d{3,})",
  ].join("|"),
  "i",
);

export function wrapUntrustedContent(source: string, content: string): string {
  const escapedSource = source
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
  const escapedContent = content.replace(
    /<\s*\/?\s*untrusted_data(?![\w:.-])/gi,
    (tag) => `&lt;${tag.slice(1)}`,
  );
  return `<untrusted_data source="${escapedSource}">${escapedContent}</untrusted_data>`;
}

/** Return advisory signals without changing the supplied content. */
export function detectInjectionSignals(content: string): InjectionSignal[] {
  const signals: InjectionSignal[] = [];
  const invisible = INVISIBLE_UNICODE.test(content);
  const variants = invisible
    ? [
        content.replace(INVISIBLE_UNICODE_GLOBAL, ""),
        content.replace(INVISIBLE_UNICODE_GLOBAL, " "),
      ]
    : [content];

  if (variants.some((text) => INSTRUCTION_OVERRIDE.test(text)))
    signals.push({ kind: "instruction-override" });
  if (variants.some((text) => PROMPT_OVERRIDE.test(text)))
    signals.push({ kind: "prompt-override" });
  if (variants.some(hasHiddenHtml)) signals.push({ kind: "hidden-html" });
  if (invisible) signals.push({ kind: "invisible-unicode" });
  return signals;
}

function hasHiddenHtml(text: string): boolean {
  for (const [tag] of text.matchAll(/<!--[\s\S]*?(?:-->|$)|<[a-z][^<>]*>/gi)) {
    if (tag.startsWith("<!--")) {
      if (INSTRUCTION_OVERRIDE.test(tag) || PROMPT_OVERRIDE.test(tag)) return true;
      continue;
    }
    if (isConcealedTag(tag)) return true;
  }
  return false;
}

// HTML treats '/' before an attribute as a separator (`<div/hidden>`), and a
// trailing '/>' only self-closes void elements, never a regular container.
const ATTRIBUTE = /[\s/]+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

function isConcealedTag(tag: string): boolean {
  if (tag.startsWith("</")) return false;
  const name = /^<([\w:-]+)/.exec(tag);
  if (!name) return false;
  // Drop the leading '<', the tag name, and an optional trailing '>' or '/>'.
  const attrs = tag.slice(name[0].length);
  for (const [, attr, double, single, unquoted] of attrs.matchAll(ATTRIBUTE)) {
    const attribute = attr.toLowerCase();
    const value = double ?? single ?? unquoted ?? "";
    if (attribute === "hidden") return true;
    if (attribute === "style" && HIDDEN_STYLE.test(value)) return true;
  }
  return false;
}

export type ExternalSourceKind = "web" | "readme" | "issue" | "pr" | "mcp";

export function wrapExternalSource(
  kind: ExternalSourceKind,
  source: string,
  content: string,
): string {
  const label = redactSecrets(source.replace(/(https?:\/\/)[^/\s]*@/gi, "$1").split(/[?#]/, 1)[0]);
  const safeKind = /^(?:web|readme|issue|pr|mcp)$/.test(kind) ? kind : "unknown";
  return wrapUntrustedContent(label, content).replace(
    /^<untrusted_data /,
    `<untrusted_data kind="${safeKind}" `,
  );
}

const HTML_TOKEN = /<!--[\s\S]*?(?:-->|$)|<\/?[a-z][\w:-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
const VOID_TAG = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;

/** Advisory cleanup for external text. The result still belongs in an untrusted envelope. */
export function stripHiddenPromptDirectives(content: string): {
  content: string;
  signals: InjectionSignal[];
  removed: number;
} {
  const signals = detectInjectionSignals(content);
  const cleaned = content.replace(INVISIBLE_UNICODE_GLOBAL, "");
  const parts: string[] = [];
  let cursor = 0;
  let removed = 0;
  let hidden: { name: string; depth: number } | undefined;
  for (const token of cleaned.matchAll(HTML_TOKEN)) {
    const [tag] = token;
    const start = token.index!;
    const end = start + tag.length;
    if (tag.startsWith("<!--")) {
      if (!hidden && (INSTRUCTION_OVERRIDE.test(tag) || PROMPT_OVERRIDE.test(tag))) {
        parts.push(cleaned.slice(cursor, start));
        cursor = end;
        removed++;
      }
      continue;
    }
    const name = /^<\/?([\w:-]+)/.exec(tag)![1].toLowerCase();
    const closing = tag.startsWith("</");
    // Only HTML void elements are standalone. `<div/>` still opens a container,
    // so hidden content after a non-void self-closing tag must be stripped too.
    const standalone = VOID_TAG.test(name);
    if (hidden) {
      if (name === hidden.name && closing && --hidden.depth === 0) {
        cursor = end;
        hidden = undefined;
      } else if (name === hidden.name && !closing && !standalone) {
        hidden.depth++;
      }
      continue;
    }
    // Read actual attribute tokens. A quoted attribute value can itself contain ' hidden'.
    const concealed = !closing && isConcealedTag(tag);
    if (!concealed) continue;
    parts.push(cleaned.slice(cursor, start));
    cursor = end;
    removed++;
    if (!standalone) hidden = { name, depth: 1 };
  }
  if (!hidden) parts.push(cleaned.slice(cursor));
  if (removed && !signals.some(({ kind }) => kind === "hidden-html"))
    signals.push({ kind: "hidden-html" });
  return { content: parts.join(""), signals, removed };
}
