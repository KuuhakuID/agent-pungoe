import type { ComponentChildren, Key } from "preact";
import { useState } from "preact/hooks";
import { selectRamProfile } from "../core/ramProfile";

const defaultOverscan = selectRamProfile().virtualOverscan;

/** Exclusive end. Clamp stale scroll offsets when filtering or switching sessions. */
export function virtualWindow(
  count: number,
  scrollTop: number,
  height: number,
  rowHeight: number,
  overscan: number = defaultOverscan,
) {
  if (!(rowHeight > 0 && Number.isFinite(rowHeight))) throw new RangeError("Invalid row height");
  const viewport = Math.max(0, height);
  const top = Math.max(0, Math.min(scrollTop, count * rowHeight - viewport));
  const extra = Math.max(0, Math.floor(overscan));
  const start = Math.max(0, Math.floor(top / rowHeight) - extra);
  const end = Math.min(count, Math.ceil((top + viewport) / rowHeight) + extra);
  return { start, end, before: start * rowHeight, after: (count - end) * rowHeight };
}

/** Fixed-height rows for chat previews. Only visible items invoke renderRow. */
export function VirtualChatList<T>({
  items,
  height,
  rowHeight,
  overscan,
  itemKey,
  renderRow,
}: {
  items: readonly T[];
  height: number;
  rowHeight: number;
  overscan?: number;
  itemKey: (item: T, index: number) => Key;
  renderRow: (item: T, index: number) => ComponentChildren;
}) {
  const [top, setTop] = useState(0);
  const { start, end, before, after } = virtualWindow(
    items.length,
    top,
    height,
    rowHeight,
    overscan,
  );
  return (
    <div
      role="list"
      style={{ height, overflowY: "auto", overflowAnchor: "none" }}
      onScroll={(event) => setTop(event.currentTarget.scrollTop)}
    >
      <div aria-hidden="true" style={{ height: before }} />
      {items.slice(start, end).map((item, offset) => {
        const index = start + offset;
        return (
          <div
            role="listitem"
            key={itemKey(item, index)}
            aria-posinset={index + 1}
            aria-setsize={items.length}
            style={{ height: rowHeight, overflow: "hidden" }}
          >
            {renderRow(item, index)}
          </div>
        );
      })}
      <div aria-hidden="true" style={{ height: after }} />
    </div>
  );
}
