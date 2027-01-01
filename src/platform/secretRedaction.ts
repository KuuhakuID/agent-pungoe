import { err, FileError, type FileSystem } from "@earendil-works/pi-durable/env";
import type { Message } from "@earendil-works/pi-ai";

/** Redact credentials in text while preserving ordinary addresses and URLs. */
export function redactSecrets(text: string): string {
  return text
    .replace(
      /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?-----END \1-----/g,
      "[REDACTED_PRIVATE_KEY]",
    )
    .replace(
      /(\b(?:proxy-)?authorization["']?[ \t]*:[ \t]*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^"'\r\n,}]+)/gi,
      redactValue,
    )
    .replace(/\bBearer[ \t]+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "[REDACTED_JWT]")
    .replace(
      /((?:^|[^\w./-])(?:pungoe_bridge\.token|x-pungoe-bridge-token|(?:[\w]+[-_])*(?:SECRET(?:[-_]KEY)?|TOKEN|API[-_]?KEY|PASSWORD)|\w+(?:ApiKey|Secret|Password|Token))["']?[ \t]*(?:=|:[ \t]+|:(?=["']))[ \t]*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?!\[REDACTED)[^\s"',;#&}\]]+)/gim,
      redactValue,
    )
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, "[REDACTED_API_KEY]")
    .replace(/\b(or-[A-Za-z0-9_-]{12,})\b/gi, "[REDACTED_API_KEY]")
    .replace(/\b(gsk_[A-Za-z0-9_-]{12,})\b/g, "[REDACTED_API_KEY]")
    .replace(/\b(xai-[A-Za-z0-9_-]{12,})\b/gi, "[REDACTED_API_KEY]")
    .replace(/\b(AIza[A-Za-z0-9_-]{20,})\b/g, "[REDACTED_API_KEY]")
    .replace(
      /\b(?:(?:gh[pousr]_|github_pat_|(?:pungoe|acode)[-_](?:sk[-_]|(?:api[-_])?key[-_]))[A-Za-z0-9_-]{20,}|(?:pungoe|acode)_[A-Za-z0-9]{24,})\b/g,
      "[REDACTED_API_KEY]",
    );
}

function redactValue(_match: string, prefix: string, value: string): string {
  const quote = /^["']/.test(value) ? value[0] : "";
  return `${prefix}${quote}[REDACTED]${quote}`;
}

/** Redact the model-facing text without rewriting opaque provider content. */
export function redactOutboundMessages(messages: readonly Message[]): readonly Message[] {
  const safe = messages.map((message): Message => {
    let content = message.content;
    if (typeof content === "string") {
      content = redactSecrets(content);
    } else {
      const parts = content.map((part) => {
        if (part.type === "text") {
          const text = redactSecrets(part.text);
          if (text !== part.text) return { ...part, text };
        }
        if (part.type === "thinking") {
          const thinking = redactSecrets(part.thinking);
          if (thinking !== part.thinking) return { ...part, thinking };
        }
        return part;
      });
      if (parts.some((part, index) => part !== content[index])) content = parts as typeof content;
    }
    if (message.role === "system" && message.sections) {
      const sections = Object.entries(message.sections).map(
        ([name, text]) => [name, text === null ? text : redactSecrets(text)] as const,
      );
      if (sections.some(([name, text]) => text !== message.sections?.[name])) {
        return {
          ...message,
          content: content as typeof message.content,
          sections: Object.fromEntries(sections),
        };
      }
    }
    return content === message.content ? message : ({ ...message, content } as Message);
  });
  return safe.some((message, index) => message !== messages[index]) ? safe : messages;
}

const PRIVATE_FIELD =
  /(?:^|[-_.])(?:api[-_]?key|token|secret|password|authorization|credentials?|key[-_]?pools?|headers)$|(?:ApiKey|Token|Secret|Password|Credentials?|Headers)$/i;
// Provider-native message parts and tool schemas carry their own typed content.
const PROVIDER_CONTENT_FIELDS = new Set([
  "messages",
  "contents",
  "input",
  "system",
  "instructions",
  "systemInstruction",
  "tools",
  "tool_choice",
  "toolConfig",
]);

export function redactProviderExtras(payload: unknown): unknown {
  const scrub = (value: unknown, root = false): unknown => {
    if (typeof value === "string") return redactSecrets(value);
    if (Array.isArray(value)) {
      const safe = value.map((item) => scrub(item));
      return safe.some((item, index) => item !== value[index]) ? safe : value;
    }
    if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype)
      return value;
    const record = value as Record<string, unknown>;
    const entries = Object.entries(record);
    const safe = entries.flatMap(([key, item]) => {
      if (root && PROVIDER_CONTENT_FIELDS.has(key)) return [[key, item]];
      return PRIVATE_FIELD.test(key) ? [] : [[key, scrub(item)]];
    });
    return safe.length !== entries.length ||
      safe.some(([key, item]) => item !== record[key as string])
      ? Object.fromEntries(safe)
      : value;
  };
  return scrub(payload, true);
}

/** The signature field each assistant content part carries; values are opaque provider bytes. */
const SIGNATURE_FIELDS: Record<string, string> = {
  toolCall: "thoughtSignature",
  thinking: "thinkingSignature",
  text: "textSignature",
};

function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    // Image payloads are base64, never secrets; leave them byte-identical.
    if (record.type === "image" && typeof record.data === "string") return record;
    // Provider signatures are base64 and must round-trip byte-identical; only the string signature
    // of a known content part is kept, so anything nested elsewhere is still redacted.
    const signature = typeof record.type === "string" ? SIGNATURE_FIELDS[record.type] : undefined;
    return Object.fromEntries(
      Object.entries(record).map(([key, item]) => [
        key,
        key === signature && typeof item === "string" ? item : redactDeep(item),
      ]),
    );
  }
  return value;
}

/** Redact each complete JSON line; the line structure Pi's JSONL storage relies on is kept. */
export function redactJsonl(text: string): string {
  return text
    .split("\n")
    .map((line) => (line.trim() ? JSON.stringify(redactDeep(JSON.parse(line))) : line))
    .join("\n");
}

/** Wrap the file system Pi's JSONL storage writes through, redacting what reaches disk. */
export function redactingFileSystem(fileSystem: FileSystem): FileSystem {
  return new Proxy(fileSystem, {
    get(target, property) {
      if (property === "writeFile" || property === "appendFile") {
        const method = target[property].bind(target);
        const write: FileSystem["writeFile"] = async (path, content, context) => {
          try {
            const text = typeof content === "string" ? content : new TextDecoder().decode(content);
            return await method(
              path,
              /\.jsonl(?:\.reclaim)?$/.test(path) ? redactJsonl(text) : content,
              context,
            );
          } catch (error) {
            return err(
              new FileError(
                "unknown",
                error instanceof Error ? error.message : String(error),
                path,
              ),
            );
          }
        };
        return write;
      }
      const member = Reflect.get(target, property, target) as unknown;
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
}
