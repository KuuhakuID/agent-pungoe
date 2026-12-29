type BootMark = { stage: string; atMs: number };

let startedAt = 0;
let startTime = 0;
let marks: BootMark[] = [];

export function markBoot(stage: string): void {
  const now = performance.now();
  if (!marks.length) {
    startedAt = Date.now();
    startTime = now;
  }
  marks.push({ stage, atMs: now - startTime });
}

export function getBootSnapshot(): { startedAt: number; marks: BootMark[]; totalMs: number } {
  return {
    startedAt,
    marks: marks.map((mark) => ({ ...mark })),
    totalMs: marks[marks.length - 1]?.atMs ?? 0,
  };
}

export function resetBootMetrics(): void {
  startedAt = 0;
  startTime = 0;
  marks = [];
}
