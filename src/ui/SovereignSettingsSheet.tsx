import { useState } from "preact/hooks";
import {
  sovereignSettings,
  type RoleModelRef,
  type SovereignSettings,
} from "../core/sovereignSettings";
import { Sheet } from "./Sheet";

const flags = [
  ["godMode", "God Mode · skip approvals"],
  ["crossFolderAccess", "Allow paths outside the project"],
  ["lanUnlock", "Allow private network access"],
  ["webRelay", "Web relay"],
  ["shadowGitEnabled", "Shadow Git checkpoints"],
  ["autoRefreshCatalogs", "Auto-refresh model catalogs"],
  ["autoFailoverToByok", "Auto-failover to BYOK on quota limit"],
  ["autoHealErrors", "Auto-fix recoverable errors (403/429/5xx/context)"],
  ["autoSwitchZenToBridge", "Prefer Local Bridge over Zen direct when available"],
] as const;
const limits = [
  ["subagentMaxTurns", "Subagent turns (0 = unlimited)", 0, 10000],
  ["subagentMaxDepth", "Subagent depth", 1, 8],
  ["shadowGitRetention", "Checkpoints to keep", 1, 500],
  ["catalogRefreshHours", "Catalog interval (hours)", 1, 168],
  ["catalogMaxModels", "Models per endpoint", 1, 1000],
] as const;
const roles = ["architect", "coder", "worker", "vision"] as const;
const format = (ref?: RoleModelRef) => (ref ? ref.providerId + "/" + ref.modelId : "");

function parseRef(value: string): RoleModelRef {
  const match = /^([a-z0-9-]+)\/([^\s,]+)$/i.exec(value.trim());
  if (!match) throw new Error("Use provider/model for each model.");
  return { providerId: match[1]!, modelId: match[2]! };
}

export function SovereignSettingsSheet({ onClose }: { onClose: () => void }) {
  const [initial] = useState(() => sovereignSettings().value);
  const [error, setError] = useState("");
  const [providers, setProviders] = useState<{ id?: string; key: number }[]>(() =>
    Object.keys(initial.keyPools).map((id, key) => ({ id, key })),
  );

  function save(form: HTMLFormElement) {
    const data = new FormData(form);
    const value = (name: string) => String(data.get(name) ?? "").trim();
    const patch: Partial<SovereignSettings> = {};
    for (const [key] of flags) patch[key] = data.has(key);
    for (const [key, label, min, max] of limits) {
      const raw = value(key);
      const number = Number(raw);
      if (!raw || !Number.isInteger(number) || number < min || number > max)
        throw new Error(`${label} must be a whole number from ${min} to ${max}.`);
      patch[key] = number;
    }
    const roleModels: SovereignSettings["roleModels"] = {};
    const fallbackChains: SovereignSettings["fallbackChains"] = {};
    for (const role of roles) {
      if (value(role)) roleModels[role] = parseRef(value(role));
      const chain = value(role + "-chain");
      if (chain) fallbackChains[role] = chain.split(",").map(parseRef);
    }
    const keyPools: SovereignSettings["keyPools"] = Object.create(null);
    providers.forEach(({ id: existing }, index) => {
      const id = existing ?? value("provider" + index);
      const keys = value("pool" + index)
        .split(",")
        .map((key) => key.trim())
        .filter(Boolean);
      if (existing === undefined && !id && !keys.length) return;
      if (
        !id.trim() ||
        (existing === undefined && !/^[a-z][a-z0-9-]*$/.test(id)) ||
        Object.prototype.hasOwnProperty.call(keyPools, id)
      )
        throw new Error("Enter a unique provider ID for each pool.");
      if (!keys.length && !existing) throw new Error("Enter keys or remove the empty pool.");
      keyPools[id] = keys.length ? keys : initial.keyPools[id]!;
    });
    sovereignSettings().update({ ...patch, roleModels, fallbackChains, keyPools });
  }

  return (
    <Sheet onClose={onClose}>
      {(close) => (
        <form
          class="sovereign-settings"
          autoComplete="off"
          noValidate
          onInput={() => setError("")}
          onSubmit={(event) => {
            event.preventDefault();
            try {
              save(event.currentTarget);
              close();
            } catch (cause) {
              setError(cause instanceof Error ? cause.message : "Check the settings.");
            }
          }}
        >
          <header class="sheet-header">
            <h2>Sovereign</h2>
            <button type="button" onClick={close}>
              Cancel
            </button>
            <button type="submit" class="primary">
              Save
            </button>
          </header>
          {error && <div role="alert">{error}</div>}
          <div class="sovereign-fields">
            {flags.map(([key, label]) => (
              <label key={key}>
                {label}
                <input type="checkbox" name={key} defaultChecked={initial[key]} />
              </label>
            ))}
            {limits.map(([key, label, min, max]) => (
              <label key={key}>
                {label}
                <input
                  type="number"
                  name={key}
                  inputMode="numeric"
                  required
                  min={min}
                  max={max}
                  defaultValue={initial[key]}
                />
              </label>
            ))}
            <h3>Model routing</h3>
            <small>
              Use provider/model. Leave the primary blank to inherit. Separate fallbacks with
              commas.
            </small>
            {roles.map((role) => (
              <fieldset key={role}>
                <legend>{role}</legend>
                <input
                  name={role}
                  aria-label={role + " primary"}
                  placeholder="Primary"
                  defaultValue={format(initial.roleModels[role])}
                />
                <input
                  name={role + "-chain"}
                  aria-label={role + " fallbacks"}
                  placeholder="Fallbacks in order"
                  defaultValue={initial.fallbackChains[role]?.map(format).join(", ")}
                />
              </fieldset>
            ))}
            <h3>API key pools</h3>
            <small>
              Stored locally in plain text. Enter comma-separated keys to replace a pool. Leave
              blank to keep it.
            </small>
            {providers.map(({ id, key }, index) => (
              <fieldset key={key}>
                <input
                  aria-label="Provider ID"
                  name={"provider" + index}
                  placeholder="Provider ID"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellcheck={false}
                  readOnly={id !== undefined}
                  defaultValue={id}
                />
                <input
                  type="password"
                  autoComplete="new-password"
                  aria-label="Pool keys"
                  name={"pool" + index}
                  placeholder={id ? initial.keyPools[id]!.length + " saved" : "Keys"}
                />
                <button
                  type="button"
                  onClick={() => {
                    setError("");
                    setProviders(providers.filter((_, position) => position !== index));
                  }}
                >
                  Remove
                </button>
              </fieldset>
            ))}
            <button
              type="button"
              onClick={() => {
                setError("");
                const key = (providers[providers.length - 1]?.key ?? -1) + 1;
                setProviders([...providers, { key }]);
              }}
            >
              Add provider
            </button>
          </div>
        </form>
      )}
    </Sheet>
  );
}
