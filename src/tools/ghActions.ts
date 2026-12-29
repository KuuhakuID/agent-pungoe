export const GITHUB_API_ORIGIN = "https://api.github.com";

const OWNER = /^(?=.{1,39}$)[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
const REPO = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const FAILED_JOB_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
  "startup_failure",
]);
const FAILED_STEP_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled"]);

export type GitHubRepo = { readonly owner: string; readonly repo: string };
export type GitHubId = number | string;

export type LatestRunsOptions = {
  perPage?: number;
  branch?: string;
  event?: string;
  status?: string;
  workflow?: string;
};

export type WorkflowRunSummary = {
  readonly id: number;
  readonly name: string;
  readonly displayTitle: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly headBranch?: string;
  readonly event?: string;
  readonly runNumber?: number;
  readonly runAttempt?: number;
  readonly htmlUrl?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
};

export type WorkflowStep = {
  readonly number: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
};

export type WorkflowJob = {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly htmlUrl?: string;
  readonly steps: readonly WorkflowStep[];
};

export type FailedStep = {
  readonly jobId: number;
  readonly jobName: string;
  readonly stepNumber: number;
  readonly stepName: string;
  readonly conclusion: string;
  readonly logExcerptUrl: string;
  readonly logsUrl: string;
};

export type FailedJob = {
  readonly id: number;
  readonly name: string;
  readonly conclusion: string | null;
  readonly htmlUrl?: string;
  readonly failedSteps: readonly FailedStep[];
  readonly logsUrl: string;
  readonly runUrl: string;
};

export type LogExcerptTarget = {
  runId: GitHubId;
  jobId?: GitHubId;
  stepNumber?: number;
};

export type GitHubHttpResponse = {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText?: string;
  text(): Promise<string>;
};

export type GitHubActionsFetch = (
  url: string,
  init: { method: "GET"; headers: Record<string, string> },
) => Promise<GitHubHttpResponse>;

export type GitHubActionsClientOptions = {
  token?: string;
  fetch?: GitHubActionsFetch;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isValidToken(value: string): boolean {
  if (!value || value.length > 512 || /\s/.test(value)) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) return false;
  }
  return true;
}

export function parseRepoSlug(slug: string): GitHubRepo {
  if (typeof slug !== "string") throw new Error("Use owner/repo for the GitHub repository.");
  const parts = slug.split("/");
  if (
    parts.length !== 2 ||
    !OWNER.test(parts[0]) ||
    !REPO.test(parts[1]) ||
    parts[1].includes("..")
  )
    throw new Error("Use owner/repo for the GitHub repository.");
  return { owner: parts[0], repo: parts[1] };
}

export function normalizeGitHubId(value: GitHubId, label = "run"): string {
  const raw =
    typeof value === "number" ? (Number.isSafeInteger(value) ? String(value) : "") : value;
  if (typeof raw !== "string" || !/^[1-9]\d{0,19}$/.test(raw.trim()))
    throw new Error(`Invalid GitHub ${label} id.`);
  return raw.trim();
}

function normalizeStepNumber(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 10000)
    throw new Error("Invalid GitHub step number.");
  return value;
}

function assertQueryValue(value: string, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 256 || hasControlChar(value))
    throw new Error(`Invalid GitHub ${label} filter.`);
  return value.trim();
}

export function assertGitHubApiUrl(url: string): string {
  if (typeof url !== "string") throw new Error("GitHub API URL must be a string.");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Invalid GitHub API URL.");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "api.github.com" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  )
    throw new Error("GitHub API requests must use HTTPS api.github.com.");
  return parsed.toString();
}

function apiUrl(path: string, query?: Record<string, string | number | undefined>): string {
  const url = new URL(`${GITHUB_API_ORIGIN}/${path.replace(/^\/+/, "")}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
  }
  return assertGitHubApiUrl(url.toString());
}

export function buildRunsUrl(slug: string, options: LatestRunsOptions = {}): string {
  const { owner, repo } = parseRepoSlug(slug);
  const perPage = options.perPage ?? 10;
  if (!Number.isInteger(perPage) || perPage < 1 || perPage > 100)
    throw new Error("GitHub runs perPage must be a whole number from 1 to 100.");
  const query: Record<string, string | number | undefined> = { per_page: perPage };
  if (options.branch !== undefined) query.branch = assertQueryValue(options.branch, "branch");
  if (options.event !== undefined) {
    const event = assertQueryValue(options.event, "event");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(event)) throw new Error("Invalid GitHub event filter.");
    query.event = event;
  }
  if (options.status !== undefined) {
    const status = assertQueryValue(options.status, "status");
    if (!/^[a-z_]{1,32}$/.test(status)) throw new Error("Invalid GitHub status filter.");
    query.status = status;
  }
  let path = `/repos/${owner}/${repo}/actions/runs`;
  if (options.workflow !== undefined) {
    const workflow = assertQueryValue(options.workflow, "workflow");
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(workflow))
      throw new Error("Invalid GitHub workflow filter.");
    path = `/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs`;
  }
  return apiUrl(path, query);
}

export function buildJobsUrl(slug: string, runId: GitHubId, perPage = 100): string {
  const { owner, repo } = parseRepoSlug(slug);
  const id = normalizeGitHubId(runId, "run");
  if (!Number.isInteger(perPage) || perPage < 1 || perPage > 100)
    throw new Error("GitHub jobs perPage must be a whole number from 1 to 100.");
  return apiUrl(`/repos/${owner}/${repo}/actions/runs/${id}/jobs`, { per_page: perPage });
}

export function buildRunLogsApiUrl(slug: string, runId: GitHubId): string {
  const { owner, repo } = parseRepoSlug(slug);
  const id = normalizeGitHubId(runId, "run");
  return apiUrl(`/repos/${owner}/${repo}/actions/runs/${id}/logs`);
}

export function buildJobLogsApiUrl(slug: string, jobId: GitHubId): string {
  const { owner, repo } = parseRepoSlug(slug);
  const id = normalizeGitHubId(jobId, "job");
  return apiUrl(`/repos/${owner}/${repo}/actions/jobs/${id}/logs`);
}

export const buildRunLogsUrl = buildRunLogsApiUrl;
export const buildJobLogsUrl = buildJobLogsApiUrl;

export function buildLogExcerptUrl(slug: string, target: LogExcerptTarget): string {
  const { owner, repo } = parseRepoSlug(slug);
  const runId = normalizeGitHubId(target.runId, "run");
  if (target.jobId === undefined)
    return `https://github.com/${owner}/${repo}/actions/runs/${runId}`;
  const jobId = normalizeGitHubId(target.jobId, "job");
  const base = `https://github.com/${owner}/${repo}/actions/runs/${runId}/job/${jobId}`;
  if (target.stepNumber === undefined) return base;
  return `${base}#step:${normalizeStepNumber(target.stepNumber)}:1`;
}

function safeWebUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.startsWith("https://github.com/") ? value : undefined;
}

function asText(value: unknown, fallback: string): string {
  return typeof value === "string" && value ? value : fallback;
}

function asConclusion(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

export function parseWorkflowRuns(payload: unknown): WorkflowRunSummary[] {
  if (!isRecord(payload) || !Array.isArray(payload.workflow_runs))
    throw new Error("GitHub API returned an unexpected runs payload.");
  return payload.workflow_runs.map((item): WorkflowRunSummary => {
    if (
      !isRecord(item) ||
      typeof item.id !== "number" ||
      !Number.isSafeInteger(item.id) ||
      item.id <= 0
    )
      throw new Error("GitHub API returned an invalid workflow run.");
    const summary: WorkflowRunSummary = {
      id: item.id,
      name: asText(item.name, "Workflow"),
      displayTitle: asText(item.display_title, asText(item.name, "Workflow run")),
      status: asText(item.status, "unknown"),
      conclusion: asConclusion(item.conclusion),
      htmlUrl: safeWebUrl(item.html_url),
    };
    return {
      ...summary,
      ...(typeof item.head_branch === "string" ? { headBranch: item.head_branch } : {}),
      ...(typeof item.event === "string" ? { event: item.event } : {}),
      ...(typeof item.run_number === "number" ? { runNumber: item.run_number } : {}),
      ...(typeof item.run_attempt === "number" ? { runAttempt: item.run_attempt } : {}),
      ...(typeof item.created_at === "string" ? { createdAt: item.created_at } : {}),
      ...(typeof item.updated_at === "string" ? { updatedAt: item.updated_at } : {}),
    };
  });
}

export function parseWorkflowJobs(payload: unknown): WorkflowJob[] {
  if (!isRecord(payload) || !Array.isArray(payload.jobs))
    throw new Error("GitHub API returned an unexpected jobs payload.");
  return payload.jobs.map((item): WorkflowJob => {
    if (
      !isRecord(item) ||
      typeof item.id !== "number" ||
      !Number.isSafeInteger(item.id) ||
      item.id <= 0
    )
      throw new Error("GitHub API returned an invalid workflow job.");
    const steps: WorkflowStep[] = [];
    if (Array.isArray(item.steps)) {
      for (const rawStep of item.steps) {
        if (!isRecord(rawStep)) continue;
        if (
          typeof rawStep.number !== "number" ||
          !Number.isInteger(rawStep.number) ||
          rawStep.number < 1
        )
          continue;
        steps.push({
          number: rawStep.number,
          name: asText(rawStep.name, `Step ${rawStep.number}`),
          status: asText(rawStep.status, "unknown"),
          conclusion: asConclusion(rawStep.conclusion),
        });
      }
    }
    return {
      id: item.id,
      name: asText(item.name, "Job"),
      status: asText(item.status, "unknown"),
      conclusion: asConclusion(item.conclusion),
      htmlUrl: safeWebUrl(item.html_url),
      steps,
    };
  });
}

export function extractFailedJobs(
  slug: string,
  runId: GitHubId,
  jobs: readonly WorkflowJob[],
): FailedJob[] {
  const { owner, repo } = parseRepoSlug(slug);
  const run = normalizeGitHubId(runId, "run");
  const failed: FailedJob[] = [];
  for (const job of jobs) {
    const jobFailed = job.conclusion !== null && FAILED_JOB_CONCLUSIONS.has(job.conclusion);
    const failedSteps = job.steps
      .filter((step) => step.conclusion !== null && FAILED_STEP_CONCLUSIONS.has(step.conclusion))
      .map((step): FailedStep => ({
        jobId: job.id,
        jobName: job.name,
        stepNumber: step.number,
        stepName: step.name,
        conclusion: step.conclusion ?? "failure",
        logExcerptUrl: buildLogExcerptUrl(slug, {
          runId: run,
          jobId: job.id,
          stepNumber: step.number,
        }),
        logsUrl: buildJobLogsApiUrl(slug, job.id),
      }));
    if (!jobFailed && !failedSteps.length) continue;
    const entry: FailedJob = {
      id: job.id,
      name: job.name,
      conclusion: job.conclusion,
      failedSteps,
      logsUrl: buildJobLogsApiUrl(slug, job.id),
      runUrl: `https://github.com/${owner}/${repo}/actions/runs/${run}`,
    };
    failed.push(job.htmlUrl === undefined ? entry : { ...entry, htmlUrl: job.htmlUrl });
  }
  return failed;
}

function validateToken(token: unknown): string | undefined {
  if (token === undefined || token === null || token === "") return undefined;
  if (typeof token !== "string" || !isValidToken(token))
    throw new Error("GitHub token is invalid.");
  return token;
}

async function defaultGitHubFetch(
  url: string,
  init: { method: "GET"; headers: Record<string, string> },
): Promise<GitHubHttpResponse> {
  if (typeof fetch !== "function") throw new Error("Fetch is unavailable in this runtime.");
  const response = await fetch(url, init);
  return {
    ok: response.ok,
    status: response.status,
    statusText: response.statusText,
    text: () => response.text(),
  };
}

export class GitHubActionsClient {
  #token: string | undefined;
  #fetch: GitHubActionsFetch;

  constructor(options: GitHubActionsClientOptions = {}) {
    this.#token = validateToken(options.token);
    this.#fetch = options.fetch ?? defaultGitHubFetch;
  }

  get hasToken(): boolean {
    return Boolean(this.#token);
  }

  async latestRuns(slug: string, options: LatestRunsOptions = {}): Promise<WorkflowRunSummary[]> {
    const payload = await this.#getJson(buildRunsUrl(slug, options));
    return parseWorkflowRuns(payload);
  }

  async getRunJobs(slug: string, runId: GitHubId): Promise<WorkflowJob[]> {
    const payload = await this.#getJson(buildJobsUrl(slug, runId));
    return parseWorkflowJobs(payload);
  }

  async failedJobs(slug: string, runId: GitHubId): Promise<FailedJob[]> {
    const jobs = await this.getRunJobs(slug, runId);
    return extractFailedJobs(slug, runId, jobs);
  }

  async failedSteps(slug: string, runId: GitHubId): Promise<FailedStep[]> {
    return (await this.failedJobs(slug, runId)).flatMap((job) => job.failedSteps);
  }

  failedJobSteps(slug: string, runId: GitHubId): Promise<FailedStep[]> {
    return this.failedSteps(slug, runId);
  }

  runLogsUrl(slug: string, runId: GitHubId): string {
    return buildRunLogsApiUrl(slug, runId);
  }

  jobLogsUrl(slug: string, jobId: GitHubId): string {
    return buildJobLogsApiUrl(slug, jobId);
  }

  logExcerptUrl(slug: string, target: LogExcerptTarget): string {
    return buildLogExcerptUrl(slug, target);
  }

  async #getJson(url: string): Promise<unknown> {
    const response = await this.#get(url);
    const text = await response.text();
    if (!response.ok) {
      const detail = this.#redact(text || response.statusText || "");
      throw new Error(
        `GitHub API request failed with HTTP ${response.status}${detail ? `: ${detail}` : ""}.`,
      );
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error(`GitHub API returned invalid JSON (HTTP ${response.status}).`);
    }
  }

  async #get(url: string): Promise<GitHubHttpResponse> {
    const safeUrl = assertGitHubApiUrl(url);
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "agent-pungoe",
    };
    if (this.#token) headers.Authorization = `Bearer ${this.#token}`;
    try {
      return await this.#fetch(safeUrl, { method: "GET", headers });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`GitHub API request failed: ${this.#redact(message)}`);
    }
  }

  #redact(text: string): string {
    let safe = String(text);
    if (this.#token) safe = safe.split(this.#token).join("[REDACTED]");
    return safe.replace(/\s+/g, " ").trim().slice(0, 300);
  }
}
