/**
 * First Run Tour (#105): compact 3-card, skippable onboarding tour.
 *
 * Cards: (1) OpenCode Zen Free ready, (2) optional non-root uid=2000 setup,
 * (3) Shadow Git undo safety. Completion/skip is persisted in localStorage so the tour
 * only appears once. Exported solely through `sovereignPanelsRuntime.ts`.
 */
import { useState } from "preact/hooks";
import { t } from "../i18n";

export const FIRST_RUN_TOUR_STORAGE_KEY = "id.kuuhakuid.pungoe.firstRunTour.completed";
export const FIRST_RUN_TOUR_STEP_COUNT = 3;
export const FIRST_RUN_TOUR_STEP_IDS = [
  "opencode-bridge",
  "non-root-uid-2000",
  "shadow-git",
] as const;

export const FIRST_RUN_TOUR_STEPS = [
  {
    id: "opencode-bridge",
    titleKey: "tour.step1.title",
    bodyKey: "tour.step1.body",
    title: "OpenCode Bridge is ready",
    body: "Chat through the official OpenCode CLI bridge in Terminal-backed folders. It is prepared automatically when you send a message.",
  },
  {
    id: "non-root-uid-2000",
    titleKey: "tour.step2.title",
    bodyKey: "tour.step2.body",
    title: "Optional: run as non-root (uid=2000)",
    body: "Harden the Alpine environment by switching to the non-root uid=2000 user. Everything still works as root if you skip this.",
  },
  {
    id: "shadow-git",
    titleKey: "tour.step3.title",
    bodyKey: "tour.step3.body",
    title: "Shadow Git undo safety",
    body: "Every mutating edit creates a hidden checkpoint, so you can inspect changes and restore any step from the timeline.",
  },
] as const;

const STEP_KEYS = FIRST_RUN_TOUR_STEPS;

export type TourStorage = Pick<Storage, "getItem" | "setItem"> &
  Partial<Pick<Storage, "removeItem">>;

export type FirstRunTourStep = {
  id: string;
  title: string;
  body: string;
};

export type FirstRunTourProps = {
  storage?: TourStorage;
  /** Show even when the persisted flag is set (useful for settings previews). */
  force?: boolean;
  onDone?: () => void;
  onSkip?: () => void;
  /** Aliases used by host panels that dismiss/complete the tour. */
  onComplete?: () => void;
  onDismiss?: () => void;
  onStepChange?: (stepIndex: number) => void;
};

let memoryCompleted = false;

function resolveStorage(storage?: TourStorage): TourStorage | undefined {
  if (storage) return storage;
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function isFirstRunTourDone(storage?: TourStorage): boolean {
  const target = resolveStorage(storage);
  if (!target) return memoryCompleted;
  try {
    const value = target.getItem(FIRST_RUN_TOUR_STORAGE_KEY);
    return value === "1" || value === "true";
  } catch {
    return memoryCompleted;
  }
}

export function markFirstRunTourDone(storage?: TourStorage): void {
  memoryCompleted = true;
  const target = resolveStorage(storage);
  if (!target) return;
  try {
    target.setItem(FIRST_RUN_TOUR_STORAGE_KEY, "1");
  } catch {
    // Storage unavailable: memoryCompleted still suppresses the tour for this session.
  }
}

export function resetFirstRunTour(storage?: TourStorage): void {
  memoryCompleted = false;
  const target = resolveStorage(storage);
  if (!target) return;
  try {
    if (typeof target.removeItem === "function") target.removeItem(FIRST_RUN_TOUR_STORAGE_KEY);
    else target.setItem(FIRST_RUN_TOUR_STORAGE_KEY, "");
  } catch {
    // Ignore storage failures during reset.
  }
}

export const TOUR_STORAGE_KEY = FIRST_RUN_TOUR_STORAGE_KEY;
export const isTourCompleted = isFirstRunTourDone;
export const markTourCompleted = markFirstRunTourDone;
export const resetTour = resetFirstRunTour;

export function firstRunTourSteps(): FirstRunTourStep[] {
  return STEP_KEYS.map((step) => ({
    id: step.id,
    title: t(step.titleKey),
    body: t(step.bodyKey),
  }));
}

export function FirstRunTour({
  storage,
  force = false,
  onDone,
  onSkip,
  onComplete,
  onDismiss,
  onStepChange,
}: FirstRunTourProps) {
  const [visible, setVisible] = useState(() => force || !isFirstRunTourDone(storage));
  const [index, setIndex] = useState(0);
  if (!visible) return null;
  const step = STEP_KEYS[index] ?? STEP_KEYS[0];
  const current = index + 1;
  const go = (next: number) => {
    const clamped = Math.max(0, Math.min(STEP_KEYS.length - 1, next));
    setIndex(clamped);
    onStepChange?.(clamped);
  };
  const finish = (skipped: boolean) => {
    markFirstRunTourDone(storage);
    setVisible(false);
    if (skipped) {
      onSkip?.();
      onDismiss?.();
    } else {
      onDone?.();
      onComplete?.();
    }
  };
  return (
    <section class="first-run-tour" role="dialog" aria-label={t("tour.title")} data-step={step.id}>
      <header class="first-run-tour-head">
        <strong>{t("tour.title")}</strong>
        <span class="first-run-tour-progress">
          {t("tour.progress", { current, total: STEP_KEYS.length })}
        </span>
        <button
          type="button"
          class="sovereign-chip first-run-tour-skip"
          aria-label={t("tour.skip")}
          onClick={() => finish(true)}
        >
          {t("common.actions.skip")}
        </button>
      </header>
      <article class="first-run-tour-card" data-card={step.id}>
        <h3>{t(step.titleKey)}</h3>
        <p>{t(step.bodyKey)}</p>
      </article>
      <div class="first-run-tour-dots" aria-hidden="true">
        {STEP_KEYS.map((item, dot) => (
          <span
            key={item.id}
            class={dot === index ? "first-run-tour-dot active" : "first-run-tour-dot"}
          />
        ))}
      </div>
      <footer class="first-run-tour-actions">
        {index > 0 && (
          <button
            type="button"
            class="sovereign-chip first-run-tour-back"
            onClick={() => go(index - 1)}
          >
            {t("common.actions.back")}
          </button>
        )}
        {index < STEP_KEYS.length - 1 ? (
          <button
            type="button"
            class="sovereign-chip first-run-tour-next"
            onClick={() => go(index + 1)}
          >
            {t("common.actions.next")}
          </button>
        ) : (
          <button
            type="button"
            class="sovereign-chip first-run-tour-done"
            onClick={() => finish(false)}
          >
            {t("tour.done")}
          </button>
        )}
      </footer>
    </section>
  );
}
