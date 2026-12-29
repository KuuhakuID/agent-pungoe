/**
 * Touch swipe shortcuts (#94): Chrome-90-safe horizontal gesture recognizer.
 *
 * A right swipe opens the Shadow Git timeline; a left swipe opens the WorkLog.
 * The recognizer uses only Touch Events supported by Chrome 90 WebViews and
 * exposes pure helpers so callers can test or drive it without a DOM.
 */

export type SwipeAction = "shadow-git" | "worklog" | "none";
export type SwipeDirection = "left" | "right" | "none";

export type SwipeGestureConfig = {
  /** Minimum horizontal travel in CSS pixels. Defaults to 64. */
  thresholdPx?: number;
  /** Maximum vertical drift allowed during a horizontal swipe. Defaults to 56. */
  maxVerticalDriftPx?: number;
  /** Maximum gesture duration in milliseconds. Defaults to 1000. */
  maxDurationMs?: number;
  /** When false, gestures are ignored. Defaults to true. */
  enabled?: boolean;
  /** Optional selector; touches starting inside a matching element are ignored. */
  ignoreSelector?: string;
  /** Called when a swipe resolves to an action. */
  onAction?: (action: SwipeAction, direction: SwipeDirection) => void;
  /** Convenience callback for a right swipe (Shadow Git). */
  onShadowGit?: () => void;
  /** Convenience callback for a left swipe (WorkLog). */
  onWorkLog?: () => void;
};

export type ResolvedSwipeConfig = {
  thresholdPx: number;
  maxVerticalDriftPx: number;
  maxDurationMs: number;
  enabled: boolean;
  ignoreSelector: string;
  onAction?: (action: SwipeAction, direction: SwipeDirection) => void;
  onShadowGit?: () => void;
  onWorkLog?: () => void;
};

export const DEFAULT_SWIPE_THRESHOLD_PX = 64;
export const DEFAULT_SWIPE_MAX_VERTICAL_DRIFT_PX = 56;
export const DEFAULT_SWIPE_MAX_DURATION_MS = 1000;
export const SWIPE_ACTIONS: Readonly<Record<"left" | "right", Exclude<SwipeAction, "none">>> = {
  right: "shadow-git",
  left: "worklog",
};
export const DEFAULT_SWIPE_CONFIG: Readonly<{
  thresholdPx: number;
  maxVerticalDriftPx: number;
  maxDurationMs: number;
  enabled: boolean;
  ignoreSelector: string;
}> = {
  thresholdPx: DEFAULT_SWIPE_THRESHOLD_PX,
  maxVerticalDriftPx: DEFAULT_SWIPE_MAX_VERTICAL_DRIFT_PX,
  maxDurationMs: DEFAULT_SWIPE_MAX_DURATION_MS,
  enabled: true,
  ignoreSelector: "",
};

function positiveNumber(value: unknown, fallback: number): number {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return number;
}

export function resolveSwipeConfig(config: SwipeGestureConfig = {}): ResolvedSwipeConfig {
  const thresholdPx = positiveNumber(config.thresholdPx, DEFAULT_SWIPE_THRESHOLD_PX);
  const maxVerticalDriftPx = positiveNumber(
    config.maxVerticalDriftPx,
    DEFAULT_SWIPE_MAX_VERTICAL_DRIFT_PX,
  );
  const maxDurationMs = positiveNumber(config.maxDurationMs, DEFAULT_SWIPE_MAX_DURATION_MS);
  return {
    thresholdPx,
    maxVerticalDriftPx,
    maxDurationMs,
    enabled: config.enabled !== false,
    ignoreSelector: typeof config.ignoreSelector === "string" ? config.ignoreSelector : "",
    onAction: config.onAction,
    onShadowGit: config.onShadowGit,
    onWorkLog: config.onWorkLog,
  };
}

export type SwipeSample = {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  durationMs: number;
};

export type SwipeResolution = {
  action: SwipeAction;
  direction: SwipeDirection;
  deltaX: number;
  deltaY: number;
};

const NO_SWIPE: SwipeResolution = Object.freeze({
  action: "none",
  direction: "none",
  deltaX: 0,
  deltaY: 0,
});

/** Resolve one completed gesture without touching the DOM. */
export function resolveSwipe(
  sample: SwipeSample,
  config: SwipeGestureConfig | ResolvedSwipeConfig = {},
): SwipeResolution {
  const resolved = resolveSwipeConfig(config);
  if (!resolved.enabled) return NO_SWIPE;
  if (
    ![sample.startX, sample.startY, sample.endX, sample.endY, sample.durationMs].every(
      (value) => typeof value === "number" && Number.isFinite(value),
    )
  ) {
    return NO_SWIPE;
  }
  if (sample.durationMs < 0 || sample.durationMs > resolved.maxDurationMs) return NO_SWIPE;
  const deltaX = sample.endX - sample.startX;
  const deltaY = sample.endY - sample.startY;
  if (Math.abs(deltaY) > resolved.maxVerticalDriftPx) return NO_SWIPE;
  if (Math.abs(deltaX) < resolved.thresholdPx) return NO_SWIPE;
  const direction: SwipeDirection = deltaX > 0 ? "right" : "left";
  const action = SWIPE_ACTIONS[direction];
  return { action, direction, deltaX, deltaY };
}

type TouchPoint = { clientX: number; clientY: number };

function firstTouch(event: {
  changedTouches?: ArrayLike<TouchPoint>;
  touches?: ArrayLike<TouchPoint>;
}) {
  const list = event.changedTouches;
  const touch =
    list && list.length
      ? list[0]
      : event.touches && event.touches.length
        ? event.touches[0]
        : undefined;
  return touch && Number.isFinite(touch.clientX) && Number.isFinite(touch.clientY)
    ? touch
    : undefined;
}

function now(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function targetIgnored(target: unknown, selector: string): boolean {
  if (!selector) return false;
  const element = target as { closest?: (query: string) => unknown } | null;
  if (!element || typeof element.closest !== "function") return false;
  try {
    return Boolean(element.closest(selector));
  } catch {
    // An invalid selector should not break gesture handling.
    return false;
  }
}

/**
 * Stateful touch recognizer. Call `attach(element)` for DOM usage or feed
 * `handleTouchStart` / `handleTouchEnd` directly in tests.
 */
export class SwipeGestureRecognizer {
  #config: ResolvedSwipeConfig;
  #start: { x: number; y: number; at: number } | undefined;
  #detach: (() => void) | undefined;

  constructor(config: SwipeGestureConfig = {}) {
    this.#config = resolveSwipeConfig(config);
  }

  get config(): ResolvedSwipeConfig {
    return this.#config;
  }

  get enabled(): boolean {
    return this.#config.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.#config = { ...this.#config, enabled: enabled !== false };
    if (!this.#config.enabled) this.#start = undefined;
  }

  /** Replace configuration at runtime (for example when the threshold changes). */
  configure(config: SwipeGestureConfig): void {
    const previous = this.#config;
    this.#config = resolveSwipeConfig({
      thresholdPx: config.thresholdPx ?? previous.thresholdPx,
      maxVerticalDriftPx: config.maxVerticalDriftPx ?? previous.maxVerticalDriftPx,
      maxDurationMs: config.maxDurationMs ?? previous.maxDurationMs,
      enabled: config.enabled === undefined ? previous.enabled : config.enabled,
      ignoreSelector:
        config.ignoreSelector === undefined ? previous.ignoreSelector : config.ignoreSelector,
      onAction: config.onAction ?? previous.onAction,
      onShadowGit: config.onShadowGit ?? previous.onShadowGit,
      onWorkLog: config.onWorkLog ?? previous.onWorkLog,
    });
    if (!this.#config.enabled) this.#start = undefined;
  }

  handleTouchStart(event: {
    changedTouches?: ArrayLike<TouchPoint>;
    touches?: ArrayLike<TouchPoint>;
    target?: unknown;
  }): boolean {
    if (!this.#config.enabled) return false;
    if (targetIgnored(event?.target, this.#config.ignoreSelector)) {
      this.#start = undefined;
      return false;
    }
    const touch = firstTouch(event ?? {});
    if (!touch) {
      this.#start = undefined;
      return false;
    }
    this.#start = { x: touch.clientX, y: touch.clientY, at: now() };
    return true;
  }

  handleTouchEnd(event: {
    changedTouches?: ArrayLike<TouchPoint>;
    touches?: ArrayLike<TouchPoint>;
  }): SwipeResolution {
    const start = this.#start;
    this.#start = undefined;
    if (!start || !this.#config.enabled) return NO_SWIPE;
    const touch = firstTouch(event ?? {});
    if (!touch) return NO_SWIPE;
    const resolution = resolveSwipe(
      {
        startX: start.x,
        startY: start.y,
        endX: touch.clientX,
        endY: touch.clientY,
        durationMs: Math.max(0, now() - start.at),
      },
      this.#config,
    );
    if (resolution.action !== "none") this.#emit(resolution);
    return resolution;
  }

  handleTouchCancel(): void {
    this.#start = undefined;
  }

  attach(target: EventTarget): () => void {
    if (this.#detach) return this.#detach;
    const onStart = (event: Event) => {
      this.handleTouchStart(
        event as unknown as Parameters<SwipeGestureRecognizer["handleTouchStart"]>[0],
      );
    };
    const onEnd = (event: Event) => {
      this.handleTouchEnd(
        event as unknown as Parameters<SwipeGestureRecognizer["handleTouchEnd"]>[0],
      );
    };
    const onCancel = () => this.handleTouchCancel();
    target.addEventListener("touchstart", onStart, { passive: true } as AddEventListenerOptions);
    target.addEventListener("touchend", onEnd, { passive: true } as AddEventListenerOptions);
    target.addEventListener("touchcancel", onCancel, { passive: true } as AddEventListenerOptions);
    this.#detach = () => {
      target.removeEventListener("touchstart", onStart);
      target.removeEventListener("touchend", onEnd);
      target.removeEventListener("touchcancel", onCancel);
      this.#detach = undefined;
      this.#start = undefined;
    };
    return this.#detach;
  }

  detach(): void {
    this.#detach?.();
  }

  #emit(resolution: SwipeResolution): void {
    this.#config.onAction?.(resolution.action, resolution.direction);
    if (resolution.action === "shadow-git") this.#config.onShadowGit?.();
    else if (resolution.action === "worklog") this.#config.onWorkLog?.();
  }
}

export function createSwipeRecognizer(config: SwipeGestureConfig = {}): SwipeGestureRecognizer {
  return new SwipeGestureRecognizer(config);
}

/** Aliases kept for callers that use descriptive gesture names. */
export const TouchSwipeRecognizer = SwipeGestureRecognizer;
export const createTouchSwipeRecognizer = createSwipeRecognizer;
export const createSwipeShortcutRecognizer = createSwipeRecognizer;
export const resolveSwipeAction = resolveSwipe;
export const recognizeSwipe = resolveSwipe;

/** Convenience helper: attach the default Shadow Git / WorkLog swipe shortcuts. */
export function attachSwipeShortcuts(
  target: EventTarget,
  config: SwipeGestureConfig = {},
): () => void {
  return new SwipeGestureRecognizer(config).attach(target);
}
