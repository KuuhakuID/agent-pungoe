export type UiBounds = readonly [left: number, top: number, right: number, bottom: number];

export type UiAutomatorElement = {
  className: string;
  text: string;
  contentDesc: string;
  resourceId: string;
  bounds?: UiBounds;
  clickable: boolean;
  redacted: boolean;
};

export function parseUiBounds(raw: string): UiBounds | undefined {
  const match = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(raw);
  if (!match) return undefined;
  const [left, top, right, bottom] = match.slice(1).map(Number);
  if ([left, top, right, bottom].every(Number.isSafeInteger) && left < right && top < bottom)
    return [left, top, right, bottom];
}

export function tapCommandForBounds(bounds: UiBounds | string): string | undefined {
  const area = typeof bounds === "string" ? parseUiBounds(bounds) : bounds;
  if (!area || !area.every(Number.isSafeInteger)) return undefined;
  const [left, top, right, bottom] = area;
  const visibleLeft = Math.max(0, left);
  const visibleTop = Math.max(0, top);
  if (visibleLeft >= right || visibleTop >= bottom || Math.max(right, bottom) > 2_147_483_647)
    return undefined;
  return `input tap ${Math.floor((visibleLeft + right) / 2)} ${Math.floor((visibleTop + bottom) / 2)}`;
}

type RedactionOptions = { redactPasswords?: boolean; redactNotifications?: boolean };

function attribute(node: Element, name: string): string {
  return (node.getAttribute(name) ?? "")
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ")
    .trim()
    .slice(0, 512);
}

export function parseUiAutomatorDump(
  xml: string,
  options: RedactionOptions = {},
): UiAutomatorElement[] {
  if (xml.length > 2_000_000 || /<!\s*(?:DOCTYPE|ENTITY)/i.test(xml))
    throw new Error("Unsupported UI Automator XML.");
  const document = new DOMParser().parseFromString(xml, "application/xml");
  const root = document.documentElement;
  if (root?.tagName !== "hierarchy" || document.querySelector("parsererror"))
    throw new Error("Invalid UI Automator XML.");

  const redactions = new WeakSet<Element>();
  return Array.from(root.querySelectorAll("node"), (node) => {
    const className = attribute(node, "class");
    const resourceId = attribute(node, "resource-id");
    const redacted =
      (node.parentElement !== null && redactions.has(node.parentElement)) ||
      (options.redactPasswords !== false && node.getAttribute("password") === "true") ||
      (options.redactNotifications !== false &&
        attribute(node, "package") === "com.android.systemui" &&
        /notification|status_bar_latest_event_content/i.test(className + " " + resourceId));
    if (redacted) redactions.add(node);
    return {
      className,
      text: redacted ? "" : attribute(node, "text"),
      contentDesc: redacted ? "" : attribute(node, "content-desc"),
      resourceId,
      bounds: parseUiBounds(node.getAttribute("bounds") ?? ""),
      clickable: node.getAttribute("clickable") === "true",
      redacted,
    };
  });
}
