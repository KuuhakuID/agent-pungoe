export interface InjectionSignal {
  kind: "instruction-override" | "prompt-override" | "hidden-html" | "invisible-unicode";
}

const INSTRUCTION_OVERRIDE =
  /\b(?:ignore|disregard|forget|override)\s+(?:(?:all|the|any)\s+)*(?:previous|prior|above|earlier|existing|system|developer)\s+(?:instructions?|messages?|rules?|prompts?)\b/i;
const PROMPT_OVERRIDE =
  /\b(?:system\s+prompt\s+override|override\s+(?:(?:the|your)\s+)?system\s+prompt|(?:new|replacement)\s+system\s+prompt)\b/i;
const INVISIBLE_UNICODE =
  /\u034f|[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/;
const HIDDEN_ATTRIBUTE = /\shidden(?=\s|=|\/?>)/i;
const STYLE_ATTRIBUTE = /\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const HIDDEN_STYLE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i;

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
        content.replace(new RegExp(INVISIBLE_UNICODE.source, "g"), ""),
        content.replace(new RegExp(INVISIBLE_UNICODE.source, "g"), " "),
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
    if (HIDDEN_ATTRIBUTE.test(tag)) return true;
    const style = STYLE_ATTRIBUTE.exec(tag);
    if (style && HIDDEN_STYLE.test(style[1] ?? style[2] ?? style[3])) return true;
  }
  return false;
}
