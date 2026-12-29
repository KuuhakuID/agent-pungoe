/**
 * Omni Model Router: role-based model selection with multi-key pools and fallback chains.
 *
 * Roles: `architect` (deep reasoning), `coder` (fast precise code), `worker`
 * (cheap/fast exploration, summarization), `vision` (multimodal).
 *
 * The router is advisory at the settings layer: it resolves which provider/model a role
 * should use and how its fallback chain unfolds on transient failures (429/5xx/timeout).
 * Actual provider calls still go through Pi (one model per chat); the router decides the
 * *next* model when a run fails transiently, and which model subagents/workers inherit.
 *
 * Multi-key pools rotate per attempt so a single exhausted key does not burn the chain.
 */
import type { CustomEndpoint } from "../providers/customEndpoints";
import { getModelStats, type ModelScoreboard } from "./modelScoreboard";
import { filterRefsForProfile, profileOfRef } from "./profileManager";
import { sovereignSettings, type ModelRole, type RoleModelRef } from "./sovereignSettings";

export type RouterContext = {
  customEndpoints: readonly CustomEndpoint[];
  /** The model the chat currently runs on (fallback when a role has no own model). */
  current: RoleModelRef;
};

export type ResolvedRole = {
  role: ModelRole;
  ref: RoleModelRef;
  /** Full ordered chain: primary first, then profile-allowed fallbacks. */
  chain: RoleModelRef[];
  profile: "official" | "proxy" | "local";
};

/** Resolve the effective model for a role under the active profile. */
export function resolveRole(role: ModelRole, ctx: RouterContext): ResolvedRole {
  const settings = sovereignSettings().value;
  const profile = settings.profileId;
  const primary = settings.roleModels[role] ?? ctx.current;
  const profileOk = profileOfRef(primary, ctx.customEndpoints) === profile;
  const effective = profileOk ? primary : ctx.current;
  const fallbacks = filterRefsForProfile(
    profile,
    settings.fallbackChains[role] ?? [],
    ctx.customEndpoints,
  );
  const chain = [effective, ...fallbacks.filter((ref) => !sameRef(ref, effective))];
  return { role, ref: effective, chain, profile };
}

/** Freeze one ordered, deduplicated chain for the lifetime of a submission. */
export function fallbackChain({ current, customEndpoints }: RouterContext): RoleModelRef[] {
  const { roleModels, fallbackChains, profileId } = sovereignSettings().value;
  const role =
    (Object.keys(roleModels) as ModelRole[]).find((key) => sameRef(roleModels[key]!, current)) ??
    "coder";
  const chain = [current];
  for (const ref of filterRefsForProfile(profileId, fallbackChains[role] ?? [], customEndpoints)) {
    if (!chain.some((item) => sameRef(item, ref))) chain.push(ref);
  }
  return chain;
}

export function sameRef(a: RoleModelRef, b: RoleModelRef): boolean {
  return a.providerId === b.providerId && a.modelId === b.modelId;
}

/** Next ref in a chain after `current` fails transiently; undefined when exhausted. */
export function nextInChain(
  chain: readonly RoleModelRef[],
  current: RoleModelRef,
): RoleModelRef | undefined {
  const index = chain.findIndex((ref) => sameRef(ref, current));
  if (index < 0) return chain[0];
  return chain[index + 1];
}

/** Whether an HTTP status is worth falling back (rate limit / server / timeout). */
export function isFallbackWorthyStatus(status: number): boolean {
  return status === 429 || status === 408 || status === 425 || (status >= 500 && status <= 599);
}

/** Whether an error message looks like a transient provider failure worth falling back. */
export function looksTransient(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const status = Number(/\b(?:http|status|error)\s+(\d{3})\b/i.exec(message)?.[1] ?? Number.NaN);
  if (Number.isFinite(status)) return isFallbackWorthyStatus(status);
  return /(\b(?:429|5\d\d)\b|rate.?limit|too many requests|timed?\s?out|timeout|econnreset|etimedout|network|fetch failed|overloaded)/i.test(
    message,
  );
}

const keyCursor = new Map<string, number>();

/**
 * Pick the next key from a provider's pool (round-robin). Returns undefined when the
 * provider has no pool configured — callers then use the stored credential as-is.
 * The cursor is process-wide; rotation quality only matters across attempts.
 */
export function nextKeyFor(providerId: string): string | undefined {
  const pool = sovereignSettings().value.keyPools[providerId];
  if (!Array.isArray(pool) || !pool.length) return undefined;
  const cursor = keyCursor.get(providerId) ?? 0;
  const key = pool[cursor % pool.length]?.trim();
  keyCursor.set(providerId, cursor + 1);
  return key || undefined;
}

/** Test seam: reset the rotation cursor. */
export function resetKeyCursor(): void {
  keyCursor.clear();
}

export type TaskModelKind = "chore" | "coding" | "debug" | "architecture" | "vision";
export type ModelTask = {
  prompt: string;
  hasImages?: boolean;
  requiredContextTokens?: number;
  requireTools?: boolean;
  preferFree?: boolean;
};
export type TaskModelCandidate = RoleModelRef & {
  contextWindow?: number;
  free?: boolean;
  reasoning?: boolean;
  vision?: boolean;
  tools?: boolean;
};

export function classifyModelTask({ prompt, hasImages }: ModelTask): TaskModelKind {
  if (
    hasImages ||
    /\b(?:[\w-]+\.(?:png|jpe?g|webp)|(?:inspect|analyze|read|describe|compare)\s+(?:this\s+|the\s+|an?\s+)?(?:screenshots?|images?|photos?|diagrams?))\b/i.test(
      prompt,
    )
  )
    return "vision";
  if (
    /\b(?:debug|regression|stack trace|traceback|crash(?:es|ed)?|failing tests?|fix\b[^.\n]{0,60}\b(?:bug|error|failure))\b/i.test(
      prompt,
    )
  )
    return "debug";
  if (
    /\b(?:architect(?:ure)?|system design|design trade-?offs?|design\s+(?:a|the)\s+(?:system|service|schema))\b/i.test(
      prompt,
    )
  )
    return "architecture";
  if (
    /\b(?:implement|refactor|coding|code|unit tests?|patch|function|component|add\s+(?:a|an|the|support for)\s+(?:new\s+)?(?:feature|endpoint|test|model))\b/i.test(
      prompt,
    )
  )
    return "coding";
  return "chore";
}

/** Candidates should already be available in the caller's active profile. Ties keep input order. */
export function routeTaskModel(
  task: ModelTask,
  candidates: readonly TaskModelCandidate[],
  scoreboard: ModelScoreboard = [],
) {
  const kind = classifyModelTask(task);
  const context = task.requiredContextTokens ?? 0;
  if (!Number.isSafeInteger(context) || context < 0) throw new Error("Invalid task context size.");
  const ranked = candidates
    .flatMap((model) => {
      const window =
        Number.isFinite(model.contextWindow) && model.contextWindow! > 0 ? model.contextWindow! : 0;
      if (
        (kind === "vision" && !model.vision) ||
        (task.requireTools && !model.tools) ||
        window < context
      )
        return [];
      const stats = getModelStats(scoreboard, model);
      const confidence = Math.min(1, stats.sampleCount / 8);
      const success = 0.85 + ((stats.successRate ?? 0.85) - 0.85) * confidence;
      const responsiveness = stats.ttftMs === undefined ? 0 : 1 / (1 + stats.ttftMs / 1_000) - 0.5;
      const speed =
        stats.tokensPerSecond === undefined ? 0 : Math.min(1, stats.tokensPerSecond / 80) - 0.5;
      const complex = kind === "architecture" || kind === "debug";
      const score =
        80 * success +
        (kind === "chore" ? 30 : 14) * (responsiveness + speed) * confidence +
        (model.reasoning ? (complex ? 18 : kind === "coding" ? 4 : 0) : 0) +
        (model.free ? (task.preferFree ? 20 : kind === "chore" ? 10 : 2) : 0) +
        Math.min(8, window / (kind === "architecture" ? 16_000 : 64_000));
      return [{ model, score }];
    })
    .sort((a, b) => b.score - a.score);
  return { kind, model: ranked[0]?.model, ranked };
}
