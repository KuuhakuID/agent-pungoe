import { useLayoutEffect, useState } from "preact/hooks";

export type WhatsNewProps = {
  version: string;
  highlights: readonly string[];
  onDismiss?: () => void;
};

const storageKey = "id.kuuhakuid.pungoe.lastSeenVersion";
let seenHere: string | undefined;

function seenVersion() {
  try {
    return seenHere ?? localStorage.getItem(storageKey) ?? undefined;
  } catch {
    return seenHere;
  }
}

function VersionCard({ version, highlights, onDismiss }: WhatsNewProps) {
  const [visible, setVisible] = useState(() => {
    const last = seenVersion();
    return !last || version.localeCompare(last, "en", { numeric: true }) > 0;
  });
  useLayoutEffect(() => {
    if (!visible) return;
    try {
      localStorage.setItem(storageKey, version);
      seenHere = undefined;
    } catch {
      seenHere = version;
    }
  }, [visible, version]);
  if (!visible) return null;
  return (
    <aside class="whats-new" aria-label="What's new">
      <button
        type="button"
        aria-label="Dismiss highlights"
        onClick={() => {
          setVisible(false);
          onDismiss?.();
        }}
      >
        Dismiss
      </button>
      <strong>What’s new in {version}</strong>
      <ul>
        {highlights.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </aside>
  );
}

export function WhatsNewCard(props: WhatsNewProps) {
  return props.highlights.length ? <VersionCard key={props.version} {...props} /> : null;
}
