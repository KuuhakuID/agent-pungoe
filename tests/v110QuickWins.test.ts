import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import plugin from "../plugin.json";
import { buildDiagnosticsReport } from "../src/core/diagnosticsReport";
import { probeZenHealth, zenHealthLabel, zenRateLimitGuidance } from "../src/opencode/zen";
import {
  redactOutboundMessages,
  redactProviderExtras,
  redactSecrets,
} from "../src/platform/secretRedaction";
import { lintShellCommand } from "../src/tools/shellDialect";
import { presentTool, toolDisplayName } from "../src/ui/transcript";

const openAi = `sk-proj-${"a".repeat(24)}`;
const anthropic = `sk-ant-api03-${"b".repeat(24)}`;
const google = `AIza${"c".repeat(35)}`;
const github = `github_pat_${"d".repeat(30)}`;
const pungoeKey = `pungoe_sk_${"e".repeat(24)}`;
const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJmb28iOiJiYXIifQ.synthetic-signature";
const pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture text\n-----END OPENSSH PRIVATE KEY-----";
const bridgeToken = "fixture-bridge-value";

describe("outbound redaction", () => {
  it("redacts text without cloning images, stripping signatures, or mutating input", () => {
    const image = { type: "image", data: openAi, mimeType: "image/png" } as const;
    const signature = anthropic;
    const call = {
      type: "toolCall",
      id: "call-1",
      name: "read",
      arguments: { path: "a.ts" },
      thoughtSignature: signature,
    } as const;
    const assistant: AssistantMessage = {
      role: "assistant",
      provider: "google",
      api: "google-generative-ai",
      model: "fixture",
      timestamp: 3,
      stopReason: "toolUse",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      content: [
        call,
        { type: "thinking", thinking: google, thinkingSignature: signature },
        { type: "text", text: github, textSignature: signature },
      ],
    };
    const messages: readonly Message[] = [
      {
        role: "system",
        content: "Setup",
        sections: { environment: `export DEMO_SECRET='secret with spaces'` },
        timestamp: 0,
      },
      {
        role: "user",
        content: `${pungoeKey}\n${jwt}\n${pem}\npungoe_bridge.token=${bridgeToken}`,
        timestamp: 1,
      },
      { role: "user", content: [image, { type: "text", text: `key ${openAi}` }], timestamp: 2 },
      assistant,
      {
        role: "toolResult",
        toolName: "read",
        toolCallId: "call-1",
        content: [
          {
            type: "text",
            text: "Authorization: Basic dXNlcjpwYXNz\nPUBLIC_URL=https://example.test/docs\nEmail: name@example.test · 203.0.113.8",
          },
        ],
        isError: false,
        timestamp: 4,
      },
    ];
    const safe = redactOutboundMessages(messages);
    expect(safe[0]).toMatchObject({ sections: { environment: "export DEMO_SECRET='[REDACTED]'" } });
    expect(safe[1]?.content).toBe(
      "[REDACTED_API_KEY]\n[REDACTED_JWT]\n[REDACTED_PRIVATE_KEY]\npungoe_bridge.token=[REDACTED]",
    );
    expect(safe[2]?.content[0]).toBe(image);
    expect(safe[2]?.content[1]).toEqual({ type: "text", text: "key [REDACTED_API_KEY]" });
    expect(safe[3]?.content[0]).toBe(call);
    expect(safe[3]?.content[1]).toEqual({
      type: "thinking",
      thinking: "[REDACTED_API_KEY]",
      thinkingSignature: signature,
    });
    expect(safe[3]?.content[2]).toEqual({
      type: "text",
      text: "[REDACTED_API_KEY]",
      textSignature: signature,
    });
    expect(safe[4]?.content[0]).toEqual({
      type: "text",
      text: "Authorization: [REDACTED]\nPUBLIC_URL=https://example.test/docs\nEmail: name@example.test · 203.0.113.8",
    });
    expect(messages[1]?.content).toContain(bridgeToken);
    expect(redactOutboundMessages(safe)).toBe(safe);
  });

  it("drops credential extras from provider payloads and keeps opaque provider data", () => {
    const contents = [{ parts: [{ inlineData: { data: openAi }, thoughtSignature: github }] }];
    const payload = {
      contents,
      max_tokens: 42,
      pungoe_bridge: { token: bridgeToken, sessionId: "fixture" },
      metadata: { apiKey: "short", nested: [{ clientSecret: "opaque", tag: jwt }] },
    };
    const safe = redactProviderExtras(payload) as typeof payload;
    expect(safe.contents).toBe(contents);
    expect(safe).toEqual({
      contents,
      max_tokens: 42,
      pungoe_bridge: { sessionId: "fixture" },
      metadata: { nested: [{ tag: "[REDACTED_JWT]" }] },
    });
    expect(payload.pungoe_bridge.token).toBe(bridgeToken);
    expect(redactSecrets('{"Authorization":"Bearer x", "PASSWORD":"short"}')).toBe(
      '{"Authorization":"[REDACTED]", "PASSWORD":"[REDACTED]"}',
    );
  });
});

describe("shell dialects", () => {
  it("flags bashisms and utility options by dialect", () => {
    const script =
      'if [[ -n "$x" ]]; then export -f f; declare -a arr; arr=(one two); grep -nP pattern; stat -c %s a; sed -i.bak s/x/y/ a; source ./env; fi';
    expect(lintShellCommand(script, "dash").map(({ code }) => code)).toEqual([
      "double-brackets",
      "export-function",
      "arrays",
      "grep-pcre",
      "stat-format",
      "sed-in-place",
      "source",
    ]);
    expect(lintShellCommand(script, "bash").map(({ code }) => code)).toEqual(["sed-in-place"]);
    expect(lintShellCommand("arr=(one two)", "sh")[0]?.code).toBe("arrays");
  });

  it("finds literal newlines in Toybox awk -v values but ignores clean POSIX commands and quoted examples", () => {
    const command = 'printf "%s" a | toybox awk -v rows="first\nsecond" \'{print rows}\'';
    expect(lintShellCommand(command, "toybox")[0]?.code).toBe("awk-multiline");
    expect(lintShellCommand(command, "sh")).toEqual([]);
    expect(
      lintShellCommand(
        'if [ -f ./env ]; then . ./env; fi\nprintf "%s\\n" "grep -P and source x" # sed -i',
        "dash",
      ),
    ).toEqual([]);
  });
});

it("exports diagnostics with allowlisted settings and redacted status text", () => {
  const report = buildDiagnosticsReport({
    timestamp: "2026-12-29T01:02:03.000Z",
    providerId: "opencode-zen",
    modelId: "big-pickle",
    boot: { startedAt: 1, totalMs: 12.5, marks: [{ stage: "workspace", atMs: 12.5 }] },
    settings: {
      godMode: true,
      keyPools: { provider: ["opaque-pool"] },
      apiKey: "opaque-key",
      headers: { cookie: "opaque-cookie" },
      token: "opaque-token",
      secret: "opaque-secret",
      roleModels: {
        coder: {
          providerId: "opencode-zen",
          modelId: "big-pickle",
          credentials: "opaque-credential",
        },
      },
    },
    bridge: { ok: true, version: "1.1.0", models: ["a", "b"] },
    deviceStatus: `Online\r\nPASSWORD=unlisted-battery`,
    userAgent: "Android WebView fixture",
  });
  for (const text of [
    "Agent Pungoe",
    plugin.version,
    "2026-12-29",
    "workspace: 12.5 ms",
    "opencode-zen",
    '"godMode": true',
    "port 8781",
    "Model count: 2",
    "PASSWORD=[REDACTED]",
    "Android WebView fixture",
  ])
    expect(report).toContain(text);
  expect(report).not.toMatch(/keyPools|credentials"|headers|opaque-|unlisted-battery|\r/);
});

it("distinguishes Zen readiness, cached fallback, and the latest quota signal", async () => {
  const fetchCatalog = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: [{ id: "big-pickle" }] }));
  await expect(probeZenHealth(fetchCatalog)).resolves.toBe("Zen Ready");
  fetchCatalog.mockRejectedValueOnce(new Error("offline"));
  await expect(probeZenHealth(fetchCatalog)).resolves.toBe("Offline (Cached)");
  fetchCatalog.mockResolvedValueOnce(new Response(null, { status: 429 }));
  await expect(probeZenHealth(fetchCatalog)).resolves.toBe("429 Rate Limited");
  expect(zenHealthLabel("Zen Ready", zenRateLimitGuidance({ status: 429 }))).toBe("Zen Ready");
  expect(zenHealthLabel("Offline (Cached)", zenRateLimitGuidance({ status: 429 }))).toBe(
    "429 Rate Limited",
  );
  expect(zenHealthLabel("Zen Ready", "HTTP 503")).toBe("Zen Ready");
});

it("gives sovereign tools readable WorkLog labels", () => {
  expect(presentTool("device_daemon", { action: "logs", name: "relay" })).toEqual({
    kind: "terminal",
    label: "Managed device daemon",
    detail: "logs relay",
  });
  expect(presentTool("device_webhook", { url: "https://example.test/trigger" }).label).toBe(
    "Sent device webhook",
  );
  expect(presentTool("load_skill", { name: "review" }).detail).toBe("review");
  expect(presentTool("pungoe_update_settings").label).toBe("Updated Acode settings");
  expect(
    presentTool("codemode", { code: "await tools.device_adb({ action: 'status' });" }),
  ).toEqual({ kind: "other", label: "Ran a script", detail: "device_adb" });
  expect(toolDisplayName("pungoe_run_command")).toBe("Pungoe run command");
});

it("summarizes recovery decisions, route health, and bridge readiness with redaction", () => {
  const report = buildDiagnosticsReport({
    timestamp: "2025-12-29T01:02:03.000Z",
    boot: { startedAt: 1, totalMs: 12.5, marks: [] },
    settings: {},
    recoveryLog: [
      { timestamp: 1766970000000, action: "stop", reason: "r1-old" },
      { timestamp: 1766970001000, action: "stop", reason: "r2-old" },
      { timestamp: 1766970002000, action: "stop", reason: "r3" },
      { timestamp: 1766970003000, action: "stop", reason: "r4" },
      { timestamp: 1766970004000, action: "stop", reason: "r5" },
      { timestamp: 1766970005000, action: "stop", reason: "r6" },
      {
        timestamp: 1766970006000,
        action: "switch-to-bridge",
        reason: "r7 quota at 10.0.0.7 token=opaque-recovery",
        providerId: "opencode-zen",
      },
    ],
    routeHealth: [
      {
        key: "route-key",
        profileId: "default",
        providerId: "opencode-zen",
        modelId: "big-pickle",
        credentialRef: "default",
        failures: 3,
        lastFailureKind: "free-quota",
        lastSuccessAt: 1766970000000,
        lastFailureAt: 1766970100000,
        quarantinedUntilMs: 1766973600000,
        updatedAt: 1766970100000,
        free: true,
      },
    ],
    bridgeReadiness: {
      ok: false,
      code: "auth_mismatch",
      detail: "Bridge rejected token=opaque-bridge-token from 10.0.0.7",
      checkedAt: 1766970100000,
    },
  });
  expect(report).toContain("## Recovery decisions");
  expect(report).toContain("### Recent auto-recovery (up to 5, newest first)");
  expect(report).toContain("switch-to-bridge");
  expect(report).toContain("r7 quota at [REDACTED_IP] token=[REDACTED]");
  expect(report).toContain("provider opencode-zen");
  expect(report).toContain("r3");
  expect(report.indexOf("r7 quota")).toBeLessThan(report.indexOf("r6"));
  expect(report).not.toContain("r1-old");
  expect(report).not.toContain("r2-old");
  expect(report).toContain("Recorded routes: 1");
  expect(report).toContain("Cooling down: 1");
  expect(report).toContain("Last failure kinds: free-quota x1");
  expect(report).toContain(
    "opencode-zen / big-pickle · free · cooling down · failures: 3 · last failure: free-quota",
  );
  expect(report).toContain("next try: 2025-12-29T02:00:00.000Z");
  expect(report).toContain("- Code: auth_mismatch");
  expect(report).toContain("- Detail: Bridge rejected token=[REDACTED] from [REDACTED_IP]");
  expect(report).not.toMatch(/opaque-recovery|opaque-bridge-token|10\.0\.0\.7/);
});
