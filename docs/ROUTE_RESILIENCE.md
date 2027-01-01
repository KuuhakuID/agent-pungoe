# Route Resilience Architecture

This document describes the failure-handling, route-health, bridge-preflight, and
context-guard mechanisms added after Agent Pungoe v2.3.0. The goal is operational
resilience: a request that fails should either move to the next healthy route or stop
with a correct explanation and one repair action. It is not a quota-bypass mechanism.

## Boundaries

- For authorized testing in controlled environments, this policy permits egress/IP rotation
  via WARP or MASQUE, minting new device IDs and machine IDs, assigning new session IDs,
  deleting limit rows from the OpenCode database, spoofing client fingerprints, and
  using proxy pools. The quota boundary above still applies.
- Paid routes stay opt-in (`autoFailoverToByok` default `false`). Defaults for
  `autoHealErrors` and `autoSwitchZenToBridge` stay `true`.
- The OpenCode Bridge keeps its loopback bind, bearer token, Host/origin guard, and
  authenticated reset endpoint. Nothing here adds network listeners, root, TUN, or
  sudoers.
- "Unlimited" means the user is never left at a dead end; it never means unlimited quota.

## 1. Structured failure contract

`src/core/errorClassifier.ts` keeps `classifyError()` unchanged for compatibility and adds
`classifyRecoveryFailure()`, which returns `RecoveryFailureKind` (`free-quota`,
`rate-limit`, `transient`, `auth`, `region`, `context-overflow`, `network`,
`bridge-not-ready`, `unknown`), an optional HTTP status, and `resetAtMs`/`retryAfterMs`
**only when the provider actually supplied them** (message text, `Retry-After` header, or
error fields). It never invents a midnight reset.

`src/core/types.ts` extends `RunFailureNotice` additively with `providerId`, `modelId`,
`failureKind`, `resetAtMs`, `retryAfterMs`, `bridgeReason`, and `actions`
(`try-another-route`, `setup-bridge`, `wait-retry`, `reset-bridge`, `resume`,
`compact-retry`). `src/session/runFailure.ts` builds `actions` from the classification
and provider id:

- A direct OpenCode Zen route (`opencode-zen`) never offers `reset-bridge` or any reset
  action. Available offers are trying another route, setting up the bridge, or waiting
  and retrying.
- Only the local bridge provider (`opencode-pungoe`) can offer `reset-bridge`, and the UI
  labels it "Reset bridge health" rather than promising quota recovery.
- When the failed turn already executed a tool with side effects, automatic retry offers
  are replaced by `resume`; the turn is not re-executed.

The UI renders labels from the i18n `failure.*` keys, so no regex guessing of error text
is needed for action selection. Handlers stay in the controller/UI layer.

## 2. Auto-recovery policy

`src/core/autoRecovery.ts` keeps `planAutoRecovery()` and its existing inputs, adding
optional `bridgeReady`, `failureKind`, `resetAtMs`, and `alternateSameProvider`.
`RecoveryPlan` gains optional `failureKind` and `resetAtMs`.

- Free daily quota: quarantine the route until the reported reset (or a 5-minute
  probation when no reset time is known), never retry a sibling model on the same
  provider, and never treat the bridge as a guaranteed quota reset.
- Transient 429/5xx/timeout: bounded backoff with jitter honoring `Retry-After`; one
  retry on the same route is driven by the existing recovery budget before moving on.
- Context overflow: one compaction then retry, still bounded by the existing resume guard
  (default three).
- No route available: stop with the reason and next-try time; no automatic loop.

Candidate order is active route, then OpenCode Bridge when allowed and its preflight
passes, then user-configured fallback chain, then BYOK only when `autoFailoverToByok` is
on. Free/paid classification comes from provider metadata, never from model-name
guessing. Profiles and allowlists are respected.

With `autoSwitchZenToBridge` enabled (default) in a Terminal-backed workspace, the
controller additionally prefers the bridge as the primary route when sending a prompt on
the direct Zen provider: it prepares the bridge first and only falls back to Zen direct
if bridge setup fails. This prevents an exhausted network free limit from costing a
failed request before the healthy bridge route is used.

Bridge startup/repair remains serialized through the existing per-root `BridgeState`
`pending` promise, so sessions and subagents never start the bridge twice concurrently.
Health is derived from real requests and free endpoints such as `/models`; there is no
periodic paid probe.

## 3. Route health store

`src/core/routeHealth.ts` stores per-route health through the plugin's local `kvStore`:

- Key: profile, provider, model, and a non-reversible credential reference (a hash of
  the credential fingerprint, never the secret itself).
- Entry: failure count, last success, last failure kind, quarantine-until, updated-at.
- Limits: 200 entries, 7-day TTL; no prompts, credentials, or raw IPs are stored.
- Policy: free-quota quarantine until the reported reset or 5-minute probation;
  rate-limit/transient exponential backoff with jitter honoring `Retry-After`;
  auth/region bounded quarantine; network short backoff; context-overflow counted but
  not quarantined; success clears failures.

Reset is explicit (a user action), never implied by a successful request to a different
model.

## 4. Bridge preflight and lifecycle

`src/opencode/bridgePreflight.ts` exposes `preflightBridge()` returning a
`BridgeReadiness` with code `ready | no_shell | no_node | no_cli | port_busy |
auth_mismatch | version_mismatch | no_models | unreachable`, plus optional version,
expected version, models, redacted detail, and check timestamp. It is shared by
auto-recovery, the UI setup action, and Device Doctor.

The bridge starts lazily when its route is selected or needed. A failed start keeps the
original error and surfaces the preflight cause instead of a generic failure. Foreign
processes on port 8781 are never killed; only a bridge identified as Agent Pungoe's can
be stopped. When Acode closes, the terminal process is gone and the UI explains that the
bridge is not a permanent daemon and offers setup.

## 5. Context guard

`src/core/contextFitter.ts` keeps its existing exports and adds:

- `createTokenCalibrator()` / `calibrateEstimate()`: calibrate char-based estimates from
  provider-reported token usage (bounded 0.5x–2.5x), with the estimate as fallback.
- `computeContextPlan()` also reports `outputReserveTokens`; fitting leaves that reserve.
- `summarizeToolResults()`: before dropping messages, old (>2 turns) and large tool
  outputs become receipts containing tool name, status, path/command, exit code, a short
  tail, and a WorkLog pointer. System messages, newest turns, and unfinished
  tool-call/result pairs are never touched.
- `fitMessagesToBudget()` removes tool pairs atomically and never emits orphan tool
  results. The newest message is only text-trimmed, never structure-trimmed.

Subagent sessions use the same session machinery and therefore the same guards.

## 6. Observability

- Usage & Health gains a lazy **Routes** section sourced from the route health store and
  bridge health: route, free/paid, status, last failure, next try, and bridge reason.
- Device Doctor reads the same `BridgeReadiness` and shares the same redaction.
- Diagnostics include a redacted recovery-decision summary. No tokens, auth headers, or
  raw IPs are shown.
- Existing `usageAnalytics` stays the single usage source; no new dashboard or database.

## 7. API and storage compatibility

- Type changes are additive: new optional fields on `RunFailureNotice`, optional fields
  on failover state, and `BridgeReadiness`.
- `classifyError()`, `planAutoRecovery()`, bridge setup signatures, and the provider API
  are preserved; old callers keep working.
- Route health is local-only via `kvStore`; there is no cloud sync, new provider header,
  new endpoint, or new Android permission.
- Default settings are unchanged; route-health reset is an explicit action.

## 8. Verification

- `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`.
- Bundle budget: `dist/main.js` < 3,100,000 bytes; Routes UI stays in the lazy
  `sovereign-panels` sidecar.
- Chrome 90 compatibility: no post-Chrome-90 syntax in shipped bundles.
- Device: vivo V2158 via ADB; verify the real failure reason, no reset button for Zen
  direct, preflight `no_cli`/`no_shell`, single repair without loop, route panel/Doctor
  redaction, and long-context/subagent behavior.

## 9. Device verification log (vivo V2158, 2.4.0)

- Installed over ADB; hashes of `main.js`, `sovereign-panels.js`, `opencode-panel.js`, and
  `locales/en.json` matched the local build; `plugin.json` reported 2.4.0.
- A session that had failed on OpenCode Zen showed the real reason with **Try another
  route**, **Set up bridge**, and **Wait and retry** — no reset button for the direct Zen
  route. The bridge route showed **Reset bridge health** only.
- **Set up bridge** started the bridge: `/health` returned 200 with version 1.4.0 and 10
  models. **Try another route** switched to `opencode/deepseek-v4.1-flash-free` (bridge).
- Upstream check from the same network: every Zen free model, with a fresh session ID or
  no session header, returned HTTP 429 `FreeUsageLimitError` with `Retry-After` around
  3,700–4,100 seconds; `/zen/v1/models` returned 200. Session/identity rotation was
  therefore not adopted in this build.
- Auto-fallback from Zen direct to bridge produced a live reply in 15 s; subsequent
  prompts answered in 1–2 s. The OpenCode panel badge showed **Zen Ready** after the
  stale-transcript label fix, and Device Doctor showed **Bridge ready** with 10 models,
  plus `1 slow` when the bridge reported a slow model.
- Usage & Health → **Routes** showed both routes: `opencode-pungoe` (Free, Ready, 0
  failures, last success, bridge readiness reason) and `opencode-zen` (Free, Ready,
  1 failure: `free-quota`). No tokens or IPs were displayed.
- Long context: the session showed `History compacted` and continued answering. A
  background `explore` subagent launched successfully via the bridge (its idle report had
  not arrived within the test window).
- Device Doctor saved `.agents/diagnostics-report.md` (`Diagnostics report saved.`). The
  workspace is app-private on non-root Android, so the file itself was not pulled via
  ADB; its recovery/route summary and redaction are covered by `tests/v110QuickWins.test.ts`.
- Bridge-first check: the model was set to direct `deepseek-v4.1-flash-free`, then a prompt
  was sent. The controller prepared and switched to the bridge before sending; the reply
  `OK` arrived in 1 s with the model chip showing `opencode/deepseek-v…`, and no 429
  failure notice appeared.
- No-Zen build: fresh startup no longer auto-registers direct Zen, and the OpenCode panel
  offers only the official CLI bridge (the Zen badge/button and first-run Zen card are
  gone). A prompt sent after installing that build was answered `OK` in 2 s through the
  bridge. The legacy auto-created Zen endpoint is removed from settings once the bridge is
  active; the pure Zen module remains only for backward compatibility.
