import { Play, Square, Terminal, Wand2, Wrench } from "lucide-preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import type { AgentController } from "../app/agentController";
import type { OpenCodeStep } from "../opencode/runtime";
import { CopyButton } from "./CopyButton";
import { Sheet } from "./Sheet";

export function OpenCodePanel({
  controller,
  onClose,
}: {
  controller: AgentController;
  onClose: () => void;
}) {
  const [state, setState] = useState(controller.state);
  useEffect(() => controller.changes.subscribe(setState), [controller]);
  useEffect(() => () => controller.stopOpenCode(), [controller]);

  const models = state.models ?? [];
  const activeModel = state.model?.id ?? models[0]?.id ?? "";
  const [modelId, setModelId] = useState(activeModel);
  const [modelTouched, setModelTouched] = useState(false);
  useEffect(() => {
    if (!modelTouched && activeModel) setModelId(activeModel);
  }, [activeModel, modelTouched]);

  const endpoint = useMemo(
    () => state.settings.customEndpoints?.find((item) => item.id === state.settings.providerId),
    [state.settings.customEndpoints, state.settings.providerId],
  );

  const [prompt, setPrompt] = useState("");
  const [maxSteps, setMaxSteps] = useState(10);
  const [allowBash, setAllowBash] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [installNode, setInstallNode] = useState(true);
  const [connecting, setConnecting] = useState<"zen" | "bridge" | null>(null);
  const [busy, setBusy] = useState<"prepare" | "run" | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [output, setOutput] = useState("");
  const [steps, setSteps] = useState<OpenCodeStep[]>([]);
  const [startedAt, setStartedAt] = useState(0);
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (!busy || !startedAt) return;
    const timer = setInterval(() => setElapsed(Math.round((Date.now() - startedAt) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [busy, startedAt]);

  const connect = async (target: "zen" | "bridge") => {
    if (connecting) return;
    setConnecting(target);
    setError("");
    setStatus("");
    try {
      if (target === "zen") {
        await controller.installOpenCodeZen();
        onClose();
        return;
      }
      const report = await controller.installOpenCodeBridge();
      setModelTouched(true);
      setModelId(report.models[0] ?? "");
      setStatus("OpenCode Bridge is selected. Close this panel to chat.");
    } catch (cause) {
      setStatus("");
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setConnecting(null);
    }
  };

  const prepare = async () => {
    if (busy) return;
    setBusy("prepare");
    setError("");
    setStatus("Preparing OpenCode…");
    try {
      setStatus(await controller.openCodeSetup(installNode));
    } catch (cause) {
      setStatus("");
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const run = async () => {
    const task = prompt.trim();
    if (!task) {
      setError("Enter a task, such as “fix the failing tests”.");
      return;
    }
    if (busy) return;
    setBusy("run");
    setError("");
    setOutput("");
    setSteps([]);
    setStatus("");
    setStartedAt(Date.now());
    setElapsed(0);
    try {
      const result = await controller.openCodeRun({
        prompt: task,
        model: modelId || undefined,
        maxSteps,
        allowBash,
        readOnly,
      });
      if (result.ok) {
        setOutput(result.text);
        setSteps(result.steps);
        setStatus(result.session ? `Session: ${result.session}` : "Done.");
      } else {
        setError(result.error ?? "OpenCode failed.");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
      setStartedAt(0);
    }
  };

  const stop = () => {
    controller.stopOpenCode();
    setStatus("Stopping…");
  };

  return (
    <Sheet class="sovereign-opencode" onClose={onClose}>
      {() => (
        <>
          <header class="sheet-header">
            <div>
              <h2>OpenCode</h2>
            </div>
            <div class="sheet-header-actions">
              <button
                type="button"
                aria-label="Prepare the local OpenCode CLI"
                disabled={Boolean(connecting || busy)}
                onClick={() => void prepare()}
              >
                <Wrench size={16} strokeWidth={2} />
              </button>
            </div>
          </header>

          <div class="oc-body">
            <div class="oc-official">
              <button
                type="button"
                class="oc-official-btn"
                onClick={() => void connect("zen")}
                disabled={Boolean(connecting || busy)}
              >
                <Wand2 size={15} strokeWidth={2} aria-hidden="true" />
                {connecting === "zen" ? "Connecting to Zen…" : "Use OpenCode Zen (Free — No Setup)"}
              </button>
              <button
                type="button"
                class="oc-official-btn oc-bridge-btn"
                onClick={() => void connect("bridge")}
                disabled={Boolean(connecting || busy)}
              >
                <Terminal size={15} strokeWidth={2} aria-hidden="true" />
                {connecting === "bridge"
                  ? "Connecting to Bridge…"
                  : "Use OpenCode Bridge (Local CLI)"}
              </button>
              <span>
                Zen works in any Acode folder with internet access. Free use has a daily limit per
                network. Bridge requires a Terminal-backed folder with <code>opencode</code>{" "}
                installed.
              </span>
            </div>

            <div class="oc-target">
              <Terminal size={14} strokeWidth={2} aria-hidden="true" />
              <span>
                Local CLI task
                {endpoint ? ` · ${endpoint.name}` : " · OpenAI-compatible endpoint required"}
              </span>
            </div>

            <label class="oc-field">
              <span>Model</span>
              {models.length ? (
                <select
                  class="oc-input"
                  value={modelId}
                  onChange={(event) => {
                    setModelTouched(true);
                    setModelId(event.currentTarget.value);
                  }}
                >
                  {models.map((model) => (
                    <option value={model.id} key={model.id}>
                      {model.name ?? model.id}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  class="oc-input"
                  value={modelId}
                  placeholder="provider/model-id"
                  onInput={(event) => {
                    setModelTouched(true);
                    setModelId(event.currentTarget.value);
                  }}
                />
              )}
            </label>

            <label class="oc-field">
              <span>Task</span>
              <textarea
                class="oc-textarea"
                rows={4}
                value={prompt}
                placeholder="For example, fix the failing tests and run them again."
                onInput={(event) => setPrompt(event.currentTarget.value)}
              />
            </label>

            <div class="oc-options">
              <label>
                <span>Max steps</span>
                <input
                  class="oc-number"
                  type="number"
                  min={1}
                  max={30}
                  value={maxSteps}
                  onInput={(event) =>
                    setMaxSteps(Math.max(1, Number(event.currentTarget.value) || 10))
                  }
                />
              </label>
              <label class="oc-check">
                <input
                  type="checkbox"
                  checked={allowBash}
                  onChange={(event) => setAllowBash(event.currentTarget.checked)}
                />
                <span>Bash</span>
              </label>
              <label class="oc-check">
                <input
                  type="checkbox"
                  checked={readOnly}
                  onChange={(event) => setReadOnly(event.currentTarget.checked)}
                />
                <span>Read-only</span>
              </label>
              <label class="oc-check">
                <input
                  type="checkbox"
                  checked={installNode}
                  onChange={(event) => setInstallNode(event.currentTarget.checked)}
                />
                <span>Install Node</span>
              </label>
            </div>

            <div class="oc-actions">
              <button
                type="button"
                class="oc-run"
                disabled={Boolean(busy || connecting) || !prompt.trim()}
                onClick={() => void run()}
              >
                <Play size={15} strokeWidth={2} aria-hidden="true" />
                {busy === "run" ? `Running ${elapsed}s` : "Run"}
              </button>
              <button type="button" class="oc-stop" disabled={busy !== "run"} onClick={stop}>
                <Square size={14} strokeWidth={2} aria-hidden="true" />
                Stop
              </button>
            </div>

            {busy === "prepare" && <div class="oc-status">Preparing…</div>}
            {status && <div class="oc-status">{status}</div>}
            {error && <div class="oc-error">{error}</div>}

            {output && (
              <div class="oc-result">
                <div class="oc-result-head">
                  <span>Result</span>
                  <CopyButton getText={() => output} />
                </div>
                <pre class="oc-output">{output}</pre>
              </div>
            )}

            {steps.length > 0 && (
              <details class="oc-steps" open>
                <summary>
                  {steps.length} tool call{steps.length === 1 ? "" : "s"}
                </summary>
                {steps.map((step, index) => (
                  <div class="oc-step" key={`${step.tool}-${index}`}>
                    <div class="oc-step-head">
                      <strong>{step.tool}</strong>
                      {typeof step.ms === "number" && <span>{step.ms}ms</span>}
                    </div>
                    <pre>{step.result}</pre>
                  </div>
                ))}
              </details>
            )}

            <p class="oc-hint">
              Use the wrench to prepare the local CLI and write its provider config outside your
              project. Then enter a task and select <strong>Run</strong>.
            </p>
          </div>
        </>
      )}
    </Sheet>
  );
}
