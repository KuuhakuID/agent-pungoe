export const SCHEDULER_LIFECYCLE = "active-session";
export const SCHEDULER_SPAWNS_DAEMONS = false;
export const MIN_INTERVAL_MS = 1_000;
export const DEFAULT_HISTORY_LIMIT = 200;
const MAX_CRON_LOOKAHEAD_MINUTES = 366 * 24 * 60;

export type CronField = {
  readonly min: number;
  readonly max: number;
  readonly values: ReadonlySet<number>;
  readonly wildcard: boolean;
};

export type ParsedCron = {
  readonly expression: string;
  readonly minute: CronField;
  readonly hour: CronField;
  readonly dayOfMonth: CronField;
  readonly month: CronField;
  readonly dayOfWeek: CronField;
};

export type ParsedSchedule =
  | { readonly kind: "interval"; readonly everyMs: number }
  | { readonly kind: "cron"; readonly expression: string; readonly parsed: ParsedCron };

export type ScheduleInput =
  | string
  | number
  | { readonly intervalMs: number }
  | { readonly everyMs: number }
  | { readonly interval: string | number }
  | { readonly cron: string };

export type SchedulerTaskContext = {
  readonly id: string;
  readonly label?: string;
  readonly scheduledFor: number;
  readonly tickAt: number;
  readonly runCount: number;
};

export type SchedulerTaskInput = {
  readonly id: string;
  readonly label?: string;
  readonly schedule: ScheduleInput;
  readonly handler?: (context: SchedulerTaskContext) => void | Promise<void>;
  readonly runImmediately?: boolean;
};

export type SchedulerTaskSnapshot = {
  readonly id: string;
  readonly label?: string;
  readonly kind: ParsedSchedule["kind"];
  readonly schedule: ParsedSchedule;
  readonly nextRunAt: number;
  readonly runCount: number;
  readonly paused: boolean;
};

export type SchedulerRun = {
  readonly taskId: string;
  readonly label?: string;
  readonly scheduledFor: number;
  readonly ranAt: number;
  readonly status: "ok" | "error";
  readonly durationMs: number;
  readonly error?: string;
};

type ScheduledTaskState = {
  id: string;
  label?: string;
  schedule: ParsedSchedule;
  handler?: (context: SchedulerTaskContext) => void | Promise<void>;
  nextRunAt: number;
  runCount: number;
  paused: boolean;
};

const CRON_FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day-of-week", min: 0, max: 7 },
] as const;

function parseCronField(raw: string, min: number, max: number, label: string): CronField {
  if (!raw) throw new Error(`Cron ${label} field is empty.`);
  const values = new Set<number>();
  let wildcard = false;
  for (const part of raw.split(",")) {
    if (!part) throw new Error(`Cron ${label} list contains an empty item.`);
    if (part === "*") {
      wildcard = true;
      for (let value = min; value <= max; value++) values.add(value);
      continue;
    }
    const stepMatch = /^\*\/(\d+)$/.exec(part);
    if (stepMatch) {
      const step = Number(stepMatch[1]);
      if (!Number.isSafeInteger(step) || step < 1 || step > max)
        throw new Error(`Cron ${label} step must be between 1 and ${max}.`);
      for (let value = min; value <= max; value += step) values.add(value);
      continue;
    }
    if (!/^\d+$/.test(part))
      throw new Error(`Cron ${label} supports only *, */N, numbers, and comma-separated lists.`);
    const value = Number(part);
    if (!Number.isSafeInteger(value) || value < min || value > max)
      throw new Error(`Cron ${label} value ${part} is out of range (${min}-${max}).`);
    values.add(label === "day-of-week" && value === 7 ? 0 : value);
  }
  return { min, max, values, wildcard };
}

/** Parse a simple 5-field cron expression: star, star-slash-N steps, numbers, and lists. */
export function parseCronExpression(expression: string): ParsedCron {
  if (typeof expression !== "string" || !expression.trim())
    throw new Error("Cron expression is required.");
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== CRON_FIELDS.length)
    throw new Error("Cron expression must contain 5 fields: minute hour day month weekday.");
  const parsed = fields.map((field, index) => {
    const definition = CRON_FIELDS[index];
    return parseCronField(field, definition.min, definition.max, definition.name);
  });
  return {
    expression: fields.join(" "),
    minute: parsed[0],
    hour: parsed[1],
    dayOfMonth: parsed[2],
    month: parsed[3],
    dayOfWeek: parsed[4],
  };
}

export function cronMatches(parsed: ParsedCron, date: Date): boolean {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return false;
  return (
    parsed.minute.values.has(date.getMinutes()) &&
    parsed.hour.values.has(date.getHours()) &&
    parsed.dayOfMonth.values.has(date.getDate()) &&
    parsed.month.values.has(date.getMonth() + 1) &&
    parsed.dayOfWeek.values.has(date.getDay())
  );
}

/** Return the next minute-aligned local time strictly after `afterMs` matching the cron. */
export function nextCronTime(parsed: ParsedCron, afterMs: number): number {
  if (typeof afterMs !== "number" || !Number.isFinite(afterMs))
    throw new Error("afterMs must be a finite timestamp.");
  const start = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  for (let offset = 0; offset <= MAX_CRON_LOOKAHEAD_MINUTES; offset++) {
    const candidate = start + offset * 60_000;
    if (cronMatches(parsed, new Date(candidate))) return candidate;
  }
  throw new Error("Cron expression does not match within the next year.");
}

function parseIntervalMs(value: number | string): number {
  let ms: number;
  if (typeof value === "number") {
    ms = value;
  } else if (typeof value === "string") {
    const match = /^(\d+)(ms|s|m|h|d)$/i.exec(value.trim());
    if (!match) throw new Error("Interval must look like 500ms, 30s, 5m, 1h, or 1d.");
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    const factor =
      unit === "ms"
        ? 1
        : unit === "s"
          ? 1_000
          : unit === "m"
            ? 60_000
            : unit === "h"
              ? 3_600_000
              : 86_400_000;
    ms = amount * factor;
  } else {
    throw new Error("Interval must be a number of milliseconds or a duration string.");
  }
  if (!Number.isSafeInteger(ms) || ms < MIN_INTERVAL_MS)
    throw new Error(`Interval must be at least ${MIN_INTERVAL_MS} ms.`);
  return ms;
}

/** Parse either an interval (`30s`, `5m`, numeric ms) or a simple cron expression. */
export function parseSchedule(input: ScheduleInput): ParsedSchedule {
  if (typeof input === "number") return { kind: "interval", everyMs: parseIntervalMs(input) };
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) throw new Error("Schedule is required.");
    if (/\s/.test(trimmed)) {
      const parsed = parseCronExpression(trimmed);
      return { kind: "cron", expression: parsed.expression, parsed };
    }
    if (/^\d+(?:ms|s|m|h|d)$/i.test(trimmed))
      return { kind: "interval", everyMs: parseIntervalMs(trimmed) };
    throw new Error("Schedule must be an interval like 30s/5m or a 5-field cron expression.");
  }
  if (input && typeof input === "object") {
    if ("cron" in input && input.cron !== undefined) {
      if (typeof input.cron !== "string") throw new Error("Cron schedule must be a string.");
      const parsed = parseCronExpression(input.cron);
      return { kind: "cron", expression: parsed.expression, parsed };
    }
    if ("everyMs" in input && input.everyMs !== undefined)
      return { kind: "interval", everyMs: parseIntervalMs(input.everyMs) };
    if ("intervalMs" in input && input.intervalMs !== undefined)
      return { kind: "interval", everyMs: parseIntervalMs(input.intervalMs) };
    if ("interval" in input && input.interval !== undefined)
      return { kind: "interval", everyMs: parseIntervalMs(input.interval) };
  }
  throw new Error("Schedule must be an interval or a 5-field cron expression.");
}

function nextRunAfter(schedule: ParsedSchedule, scheduledFor: number, now: number): number {
  if (schedule.kind === "cron") return nextCronTime(schedule.parsed, now);
  const elapsed = Math.max(0, now - scheduledFor);
  const steps = Math.floor(elapsed / schedule.everyMs) + 1;
  return scheduledFor + steps * schedule.everyMs;
}

function nextRunAtFor(schedule: ParsedSchedule, addedAt: number): number {
  return schedule.kind === "interval"
    ? addedAt + schedule.everyMs
    : nextCronTime(schedule.parsed, addedAt);
}

function snapshotTask(state: ScheduledTaskState): SchedulerTaskSnapshot {
  return {
    id: state.id,
    ...(state.label !== undefined ? { label: state.label } : {}),
    kind: state.schedule.kind,
    schedule: state.schedule,
    nextRunAt: state.nextRunAt,
    runCount: state.runCount,
    paused: state.paused,
  };
}

function assertTaskId(id: unknown): string {
  if (typeof id !== "string" || !id || id !== id.trim() || id.length > 80)
    throw new Error("Scheduled task id must be a non-empty string without surrounding whitespace.");
  for (let index = 0; index < id.length; index++) {
    const code = id.charCodeAt(index);
    if (code < 0x20 || code === 0x7f)
      throw new Error("Scheduled task id contains control characters.");
  }
  return id;
}

/**
 * Tick-driven scheduler for the currently active session. It uses no timers, child
 * processes, or OS daemons; the host session calls `tick(now)` while it is alive.
 */
export class LocalScheduler {
  readonly #tasks = new Map<string, ScheduledTaskState>();
  readonly #history: SchedulerRun[] = [];
  readonly #now: () => number;
  readonly #historyLimit: number;
  #pausedAll = false;

  constructor(options: { now?: () => number; historyLimit?: number } = {}) {
    this.#now = options.now ?? (() => Date.now());
    const limit = options.historyLimit ?? DEFAULT_HISTORY_LIMIT;
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1)
      throw new Error("historyLimit must be a positive integer.");
    this.#historyLimit = limit;
  }

  get size(): number {
    return this.#tasks.size;
  }

  get paused(): boolean {
    return this.#pausedAll;
  }

  addTask(input: SchedulerTaskInput): SchedulerTaskSnapshot {
    if (!input || typeof input !== "object") throw new Error("Scheduled task input is required.");
    const id = assertTaskId(input.id);
    if (this.#tasks.has(id)) throw new Error(`Scheduled task already exists: ${id}`);
    if (input.label !== undefined && typeof input.label !== "string")
      throw new Error("Scheduled task label must be a string.");
    if (input.handler !== undefined && typeof input.handler !== "function")
      throw new Error("Scheduled task handler must be a function.");
    if (input.runImmediately !== undefined && typeof input.runImmediately !== "boolean")
      throw new Error("runImmediately must be a boolean.");
    const schedule = parseSchedule(input.schedule);
    const addedAt = this.#now();
    const nextRunAt = input.runImmediately ? addedAt : nextRunAtFor(schedule, addedAt);
    const state: ScheduledTaskState = {
      id,
      ...(input.label !== undefined ? { label: input.label } : {}),
      schedule,
      ...(input.handler !== undefined ? { handler: input.handler } : {}),
      nextRunAt,
      runCount: 0,
      paused: false,
    };
    this.#tasks.set(id, state);
    return snapshotTask(state);
  }

  removeTask(id: string): boolean {
    return this.#tasks.delete(id);
  }

  listTasks(): SchedulerTaskSnapshot[] {
    return [...this.#tasks.values()].map(snapshotTask);
  }

  #task(id: string): ScheduledTaskState {
    const state = this.#tasks.get(id);
    if (!state) throw new Error(`Unknown scheduled task: ${id}`);
    return state;
  }

  pauseTask(id: string): SchedulerTaskSnapshot {
    const state = this.#task(id);
    state.paused = true;
    return snapshotTask(state);
  }

  /** Resume a task and realign its next run into the future to avoid catch-up bursts. */
  resumeTask(id: string, now = this.#now()): SchedulerTaskSnapshot {
    const state = this.#task(id);
    state.paused = false;
    state.nextRunAt =
      state.schedule.kind === "interval"
        ? now + state.schedule.everyMs
        : nextCronTime(state.schedule.parsed, now);
    return snapshotTask(state);
  }

  pauseAll(): void {
    this.#pausedAll = true;
  }

  resumeAll(now = this.#now()): void {
    this.#pausedAll = false;
    for (const state of this.#tasks.values()) {
      if (state.paused) continue;
      state.nextRunAt =
        state.schedule.kind === "interval"
          ? now + state.schedule.everyMs
          : nextCronTime(state.schedule.parsed, now);
    }
  }

  getHistory(taskId?: string): SchedulerRun[] {
    const rows =
      taskId === undefined ? this.#history : this.#history.filter((run) => run.taskId === taskId);
    return rows.map((run) => ({ ...run }));
  }

  clearHistory(): void {
    this.#history.length = 0;
  }

  #record(run: SchedulerRun): void {
    this.#history.push(run);
    if (this.#history.length > this.#historyLimit)
      this.#history.splice(0, this.#history.length - this.#historyLimit);
  }

  /** Run every due task at most once for this tick and append the outcomes to history. */
  async tick(now = this.#now()): Promise<SchedulerRun[]> {
    if (typeof now !== "number" || !Number.isFinite(now))
      throw new Error("tick timestamp must be a finite number.");
    const runs: SchedulerRun[] = [];
    if (this.#pausedAll) return runs;
    for (const state of this.#tasks.values()) {
      if (state.paused) continue;
      if (state.nextRunAt > now) continue;
      const scheduledFor = state.nextRunAt;
      state.nextRunAt = nextRunAfter(state.schedule, scheduledFor, now);
      state.runCount += 1;
      const startedAt = this.#now();
      let status: SchedulerRun["status"] = "ok";
      let errorText: string | undefined;
      try {
        if (state.handler) {
          await state.handler({
            id: state.id,
            ...(state.label !== undefined ? { label: state.label } : {}),
            scheduledFor,
            tickAt: now,
            runCount: state.runCount,
          });
        }
      } catch (error) {
        status = "error";
        const message = error instanceof Error ? error.message : String(error);
        errorText = message.replace(/[\r\n]+/g, " ").slice(0, 500) || "Scheduled task failed.";
      }
      const durationMs = Math.max(0, this.#now() - startedAt);
      const run: SchedulerRun = {
        taskId: state.id,
        ...(state.label !== undefined ? { label: state.label } : {}),
        scheduledFor,
        ranAt: now,
        status,
        durationMs,
        ...(errorText !== undefined ? { error: errorText } : {}),
      };
      this.#record(run);
      runs.push(run);
    }
    return runs;
  }
}
