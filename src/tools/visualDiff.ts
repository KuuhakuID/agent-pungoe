import { shellQuote } from "./scopedStorageBridge";

export type ScreencapFormat = "png" | "raw";

export type ScreencapOptions = {
  format?: ScreencapFormat;
};

const ADB_SERIAL = /^[A-Za-z0-9._:\-[\]]+$/;

export function validateScreencapSerial(serial: string): string {
  if (typeof serial !== "string" || !serial || serial !== serial.trim())
    throw new Error("Use a valid ADB device serial without whitespace.");
  if (!ADB_SERIAL.test(serial))
    throw new Error("Use a valid ADB device serial without shell characters.");
  return serial;
}

/** Build a host-shell-safe command that streams a device screenshot from stdout. */
export function buildScreencapCommand(serial?: string, options: ScreencapOptions = {}): string {
  const format = options.format ?? "png";
  if (format !== "png" && format !== "raw") throw new Error("Screencap format must be png or raw.");
  const target = serial === undefined ? "" : ` -s ${shellQuote(validateScreencapSerial(serial))}`;
  return `adb${target} exec-out screencap${format === "png" ? " -p" : ""}`;
}

export type RgbaFrame = {
  width: number;
  height: number;
  data: Uint8Array;
};

export type VisualDiffOptions = {
  /** Frame width, required for raw byte buffers and checked against frame objects. */
  width?: number;
  /** Frame height, required for raw byte buffers and checked against frame objects. */
  height?: number;
  /** Rows hidden from comparison at the top (status bar). */
  topMaskPx?: number;
  /** Rows hidden from comparison at the bottom (navigation bar). */
  bottomMaskPx?: number;
  /** Per-channel tolerance before a pixel counts as changed (0-255). */
  tolerance?: number;
  /** Tile size used to group changed pixels into connected regions. */
  tileSize?: number;
};

export type ChangedRegion = {
  x: number;
  y: number;
  width: number;
  height: number;
  diffPixels: number;
};

export type VisualDiffResult = {
  diffPixels: number;
  totalPixels: number;
  diffPercent: number;
  changedRegions: ChangedRegion[];
};

type ResolvedFrame = {
  width: number;
  height: number;
  data: Uint8Array;
};

function isFrameObject(value: Uint8Array | RgbaFrame): value is RgbaFrame {
  return typeof value === "object" && value !== null && "data" in value && "width" in value;
}

function positiveDimension(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new Error(`${label} must be a positive integer.`);
  return value;
}

function resolveFrame(
  value: Uint8Array | RgbaFrame,
  label: string,
  options: VisualDiffOptions,
): ResolvedFrame {
  let width: number;
  let height: number;
  let data: Uint8Array;
  if (isFrameObject(value)) {
    if (!(value.data instanceof Uint8Array))
      throw new Error(`${label} RGBA data must be a Uint8Array.`);
    width = positiveDimension(value.width, `${label} width`);
    height = positiveDimension(value.height, `${label} height`);
    data = value.data;
    if (options.width !== undefined && options.width !== width)
      throw new Error(`${label} width does not match options.width.`);
    if (options.height !== undefined && options.height !== height)
      throw new Error(`${label} height does not match options.height.`);
  } else {
    if (!(value instanceof Uint8Array)) throw new Error(`${label} RGBA data must be a Uint8Array.`);
    width = positiveDimension(options.width, "options.width");
    height = positiveDimension(options.height, "options.height");
    data = value;
  }
  const pixels = width * height;
  if (!Number.isSafeInteger(pixels) || pixels > 100_000_000)
    throw new Error(`${label} frame is too large to compare.`);
  if (data.length !== pixels * 4)
    throw new Error(`Expected ${pixels * 4} RGBA bytes for ${label}, received ${data.length}.`);
  return { width, height, data };
}

function nonnegativeInteger(value: unknown, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`${label} must be a nonnegative integer.`);
  return value;
}

function channelTolerance(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 255)
    throw new Error("tolerance must be an integer between 0 and 255.");
  return value;
}

type TileChange = {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  diffPixels: number;
};

/**
 * Compare two raw RGBA frames while ignoring configurable status/navigation bar rows.
 * Pure byte-buffer implementation: no DOM, decoder, or external service is required.
 */
export function compareRgbaFrames(
  baseline: Uint8Array | RgbaFrame,
  candidate: Uint8Array | RgbaFrame,
  options: VisualDiffOptions = {},
): VisualDiffResult {
  const first = resolveFrame(baseline, "baseline", options);
  const second = resolveFrame(candidate, "candidate", options);
  if (first.width !== second.width || first.height !== second.height)
    throw new Error("Baseline and candidate frames must have the same dimensions.");

  const { width, height } = first;
  const topMask = Math.min(height, nonnegativeInteger(options.topMaskPx, 0, "topMaskPx"));
  const bottomMask = Math.min(height, nonnegativeInteger(options.bottomMaskPx, 0, "bottomMaskPx"));
  const activeTop = topMask;
  const activeBottom = Math.max(activeTop, height - bottomMask);
  const activeRows = activeBottom - activeTop;
  const totalPixels = width * activeRows;
  const tolerance = channelTolerance(options.tolerance);
  const tileSize = Math.max(1, nonnegativeInteger(options.tileSize, 32, "tileSize"));

  if (totalPixels === 0 || first.data === second.data) {
    return { diffPixels: 0, totalPixels, diffPercent: 0, changedRegions: [] };
  }

  const columns = Math.ceil(width / tileSize);
  const tiles = new Map<number, TileChange>();
  let diffPixels = 0;

  for (let y = activeTop; y < activeBottom; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      const delta =
        Math.abs(first.data[offset] - second.data[offset]) > tolerance ||
        Math.abs(first.data[offset + 1] - second.data[offset + 1]) > tolerance ||
        Math.abs(first.data[offset + 2] - second.data[offset + 2]) > tolerance ||
        Math.abs(first.data[offset + 3] - second.data[offset + 3]) > tolerance;
      if (!delta) continue;
      diffPixels += 1;
      const tileX = Math.floor(x / tileSize);
      const tileY = Math.floor(y / tileSize);
      const key = tileY * columns + tileX;
      const existing = tiles.get(key);
      if (existing) {
        existing.minX = Math.min(existing.minX, x);
        existing.minY = Math.min(existing.minY, y);
        existing.maxX = Math.max(existing.maxX, x);
        existing.maxY = Math.max(existing.maxY, y);
        existing.diffPixels += 1;
      } else {
        tiles.set(key, { minX: x, minY: y, maxX: x, maxY: y, diffPixels: 1 });
      }
    }
  }

  const visited = new Set<number>();
  const changedRegions: ChangedRegion[] = [];
  for (const startKey of tiles.keys()) {
    if (visited.has(startKey)) continue;
    const queue: number[] = [startKey];
    visited.add(startKey);
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = -1;
    let maxY = -1;
    let regionPixels = 0;
    while (queue.length > 0) {
      const key = queue.pop();
      if (key === undefined) break;
      const tile = tiles.get(key);
      if (!tile) continue;
      minX = Math.min(minX, tile.minX);
      minY = Math.min(minY, tile.minY);
      maxX = Math.max(maxX, tile.maxX);
      maxY = Math.max(maxY, tile.maxY);
      regionPixels += tile.diffPixels;
      const tileX = key % columns;
      const tileY = Math.floor(key / columns);
      const neighbours: readonly [number, number][] = [
        [tileX - 1, tileY],
        [tileX + 1, tileY],
        [tileX, tileY - 1],
        [tileX, tileY + 1],
      ];
      for (const [nx, ny] of neighbours) {
        if (nx < 0 || ny < 0 || nx >= columns) continue;
        const nextKey = ny * columns + nx;
        if (!tiles.has(nextKey) || visited.has(nextKey)) continue;
        visited.add(nextKey);
        queue.push(nextKey);
      }
    }
    changedRegions.push({
      x: minX,
      y: minY,
      width: maxX - minX + 1,
      height: maxY - minY + 1,
      diffPixels: regionPixels,
    });
  }
  changedRegions.sort((left, right) => left.y - right.y || left.x - right.x);

  return {
    diffPixels,
    totalPixels,
    diffPercent: totalPixels === 0 ? 0 : (diffPixels / totalPixels) * 100,
    changedRegions,
  };
}
