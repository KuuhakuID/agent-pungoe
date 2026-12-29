import { useEffect, useState } from "preact/hooks";

export const SNIPPET_VAULT_STORAGE_KEY = "id.kuuhakuid.pungoe.snippetVault.v1";
const MAX_TEMPLATE_LENGTH = 4000;
const MAX_TITLE_LENGTH = 120;
const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
const VARIABLE_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const PACKAGE_VALUE = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;

export type SnippetVariableName = "pkg" | "port";
export type SnippetVariables = Partial<Record<SnippetVariableName, string | number>>;

export type Snippet = {
  readonly id: string;
  readonly title: string;
  readonly template: string;
  readonly createdAt: number;
  readonly updatedAt: number;
};

export type CommandSnippet = Snippet;

export type TemplateValidation =
  | { readonly valid: true; readonly variables: readonly SnippetVariableName[] }
  | { readonly valid: false; readonly error: string };

export type SnippetStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export type SnippetVaultProps = {
  storage?: SnippetStorage;
  initialVariables?: SnippetVariables;
  onUse?: (command: string, snippet: Snippet) => void;
  onToast?: (message: string) => void;
};

const SUPPORTED_VARIABLES: readonly SnippetVariableName[] = ["pkg", "port"];
let memorySnippets: Snippet[] = [];

export function validateSnippetTemplate(template: string): TemplateValidation {
  if (typeof template !== "string" || !template.trim())
    return { valid: false, error: "Snippet template is required." };
  if (template.includes("\0"))
    return { valid: false, error: "Snippet template cannot contain NUL." };
  if (template.length > MAX_TEMPLATE_LENGTH)
    return { valid: false, error: "Snippet template is too long." };
  const text = template.replace(/\r\n?/g, "\n");
  const variables: SnippetVariableName[] = [];
  const pattern = /\{\{([^{}]*)\}\}/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const between = text.slice(cursor, match.index);
    if (between.includes("{{") || between.includes("}}"))
      return { valid: false, error: "Snippet template has an unclosed or malformed placeholder." };
    const rawName = match[1].trim();
    if (!VARIABLE_NAME.test(rawName))
      return { valid: false, error: "Use simple placeholder names like {{pkg}} or {{port}}." };
    if (!SUPPORTED_VARIABLES.includes(rawName as SnippetVariableName))
      return { valid: false, error: `Unsupported snippet variable: {{${rawName}}}.` };
    const name = rawName as SnippetVariableName;
    if (!variables.includes(name)) variables.push(name);
    cursor = match.index + match[0].length;
  }
  const tail = text.slice(cursor);
  if (tail.includes("{{") || tail.includes("}}"))
    return { valid: false, error: "Snippet template has an unclosed or malformed placeholder." };
  return { valid: true, variables };
}

function normalizeVariableValue(
  name: SnippetVariableName,
  value: string | number | undefined,
): string {
  if (value === undefined || value === null)
    throw new Error(`Missing snippet variable: {{${name}}}.`);
  const raw =
    typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!raw) throw new Error(`Missing snippet variable: {{${name}}}.`);
  if (name === "pkg") {
    if (raw.length > 214 || raw.includes("..") || raw.includes("//") || !PACKAGE_VALUE.test(raw))
      throw new Error(
        "Invalid {{pkg}} value: use a package name without spaces, shell operators or HTML.",
      );
    return raw;
  }
  if (!/^\d{1,5}$/.test(raw)) throw new Error("Invalid {{port}} value: use a whole port number.");
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Invalid {{port}} value: use a port from 1 to 65535.");
  return String(port);
}

export function renderSnippetTemplate(template: string, vars: SnippetVariables = {}): string {
  const validation = validateSnippetTemplate(template);
  if (!validation.valid) throw new Error(validation.error);
  const text = template.replace(/\r\n?/g, "\n");
  return text.replace(PLACEHOLDER, (_match, rawName: string) => {
    const name = rawName.trim() as SnippetVariableName;
    return normalizeVariableValue(name, vars[name]);
  });
}

function resolveStorage(storage?: SnippetStorage): SnippetStorage | undefined {
  if (storage) return storage;
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function normalizeStoredSnippet(value: unknown): Snippet | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || !record.id.trim()) return undefined;
  if (typeof record.title !== "string" || !record.title.trim()) return undefined;
  if (typeof record.template !== "string" || !validateSnippetTemplate(record.template).valid)
    return undefined;
  const createdAt =
    typeof record.createdAt === "number" && Number.isFinite(record.createdAt)
      ? record.createdAt
      : 0;
  const updatedAt =
    typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)
      ? record.updatedAt
      : createdAt;
  return {
    id: record.id.trim(),
    title: record.title.trim().slice(0, MAX_TITLE_LENGTH),
    template: record.template.replace(/\r\n?/g, "\n"),
    createdAt,
    updatedAt,
  };
}

export function listSnippets(storage?: SnippetStorage): Snippet[] {
  const target = resolveStorage(storage);
  let raw: string | null = null;
  if (target) {
    try {
      raw = target.getItem(SNIPPET_VAULT_STORAGE_KEY);
    } catch {
      return memorySnippets.map((snippet) => ({ ...snippet }));
    }
  } else {
    return memorySnippets.map((snippet) => ({ ...snippet }));
  }
  if (!raw) {
    if (!target) return memorySnippets.map((snippet) => ({ ...snippet }));
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const snippets: Snippet[] = [];
    for (const item of parsed) {
      const snippet = normalizeStoredSnippet(item);
      if (!snippet || seen.has(snippet.id)) continue;
      seen.add(snippet.id);
      snippets.push(snippet);
    }
    return snippets;
  } catch {
    return [];
  }
}

export function saveSnippets(snippets: readonly Snippet[], storage?: SnippetStorage): void {
  const target = resolveStorage(storage);
  const clean: Snippet[] = [];
  const seen = new Set<string>();
  for (const raw of snippets) {
    const snippet = normalizeStoredSnippet(raw);
    if (!snippet || seen.has(snippet.id)) continue;
    seen.add(snippet.id);
    clean.push(snippet);
  }
  if (!target) {
    memorySnippets = clean;
    return;
  }
  target.setItem(SNIPPET_VAULT_STORAGE_KEY, JSON.stringify(clean));
}

function nextSnippetId(existing: readonly Snippet[]): string {
  const ids = new Set(existing.map((snippet) => snippet.id));
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = `snippet-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    if (!ids.has(id)) return id;
  }
  return `snippet-${Date.now().toString(36)}-${existing.length + 1}`;
}

function validateSnippetTitle(title: string): string {
  if (typeof title !== "string") throw new Error("Snippet title is required.");
  const clean = title.replace(/\s+/g, " ").trim();
  if (!clean) throw new Error("Snippet title is required.");
  if (clean.length > MAX_TITLE_LENGTH)
    throw new Error(`Snippet title must be ${MAX_TITLE_LENGTH} characters or fewer.`);
  return clean;
}

function validateNewTemplate(template: string): string {
  const clean = template.replace(/\r\n?/g, "\n");
  const validation = validateSnippetTemplate(clean);
  if (!validation.valid) throw new Error(validation.error);
  return clean;
}

export function getSnippet(id: string, storage?: SnippetStorage): Snippet | undefined {
  return listSnippets(storage).find((snippet) => snippet.id === id);
}

export function createSnippet(
  input: { title: string; template: string },
  storage?: SnippetStorage,
): Snippet {
  const title = validateSnippetTitle(input.title);
  const template = validateNewTemplate(input.template);
  const current = listSnippets(storage);
  const now = Date.now();
  const snippet: Snippet = {
    id: nextSnippetId(current),
    title,
    template,
    createdAt: now,
    updatedAt: now,
  };
  saveSnippets([...current, snippet], storage);
  return { ...snippet };
}

export function updateSnippet(
  id: string,
  patch: { title?: string; template?: string },
  storage?: SnippetStorage,
): Snippet | undefined {
  if (typeof id !== "string" || !id) return undefined;
  const current = listSnippets(storage);
  const index = current.findIndex((snippet) => snippet.id === id);
  if (index < 0) return undefined;
  const existing = current[index];
  const updated: Snippet = {
    ...existing,
    title: patch.title === undefined ? existing.title : validateSnippetTitle(patch.title),
    template:
      patch.template === undefined ? existing.template : validateNewTemplate(patch.template),
    updatedAt: Date.now(),
  };
  const next = [...current];
  next[index] = updated;
  saveSnippets(next, storage);
  return { ...updated };
}

export function deleteSnippet(id: string, storage?: SnippetStorage): boolean {
  if (typeof id !== "string" || !id) return false;
  const current = listSnippets(storage);
  const next = current.filter((snippet) => snippet.id !== id);
  if (next.length === current.length) return false;
  saveSnippets(next, storage);
  return true;
}

export function clearSnippets(storage?: SnippetStorage): void {
  saveSnippets([], storage);
}

async function copyCommand(command: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(command);
      return true;
    }
  } catch {
    // Fall through to the selection-based fallback.
  }
  try {
    const area = document.createElement("textarea");
    area.value = command;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const copied = typeof document.execCommand === "function" && document.execCommand("copy");
    area.remove();
    return Boolean(copied);
  } catch {
    return false;
  }
}

export function SnippetVault({ storage, initialVariables, onUse, onToast }: SnippetVaultProps) {
  const [snippets, setSnippets] = useState<Snippet[]>(() => listSnippets(storage));
  const [pkg, setPkg] = useState(
    initialVariables?.pkg === undefined ? "" : String(initialVariables.pkg),
  );
  const [port, setPort] = useState(
    initialVariables?.port === undefined ? "" : String(initialVariables.port),
  );
  const [title, setTitle] = useState("");
  const [template, setTemplate] = useState("");
  const [editingId, setEditingId] = useState<string | undefined>();
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  useEffect(() => {
    setSnippets(listSnippets(storage));
  }, [storage]);

  const refresh = () => setSnippets(listSnippets(storage));
  const preview = (snippet: Snippet): { command?: string; error?: string } => {
    try {
      return { command: renderSnippetTemplate(snippet.template, { pkg, port }) };
    } catch (cause) {
      return { error: cause instanceof Error ? cause.message : "Invalid snippet." };
    }
  };

  const resetForm = () => {
    setTitle("");
    setTemplate("");
    setEditingId(undefined);
  };

  const saveForm = () => {
    try {
      const cleanTitle = validateSnippetTitle(title);
      const cleanTemplate = validateNewTemplate(template);
      if (editingId) {
        const updated = updateSnippet(
          editingId,
          { title: cleanTitle, template: cleanTemplate },
          storage,
        );
        if (!updated) throw new Error("Snippet no longer exists.");
        setMessage("Snippet updated.");
      } else {
        createSnippet({ title: cleanTitle, template: cleanTemplate }, storage);
        setMessage("Snippet saved.");
      }
      refresh();
      resetForm();
      setError("");
    } catch (cause) {
      setMessage("");
      setError(cause instanceof Error ? cause.message : "Could not save snippet.");
    }
  };

  const startEdit = (snippet: Snippet) => {
    setEditingId(snippet.id);
    setTitle(snippet.title);
    setTemplate(snippet.template);
    setError("");
    setMessage("Editing snippet.");
  };

  const removeSnippet = (id: string) => {
    const removed = deleteSnippet(id, storage);
    if (removed) {
      refresh();
      if (editingId === id) resetForm();
      setError("");
      setMessage("Snippet deleted.");
    } else {
      setMessage("");
      setError("Snippet no longer exists.");
    }
  };

  const useSnippet = async (snippet: Snippet) => {
    let command: string;
    try {
      command = renderSnippetTemplate(snippet.template, { pkg, port });
    } catch (cause) {
      setMessage("");
      setError(cause instanceof Error ? cause.message : "Invalid snippet.");
      return;
    }
    if (onUse) {
      onUse(command, snippet);
      setError("");
      setMessage("Snippet inserted.");
      return;
    }
    const copied = await copyCommand(command);
    setError("");
    setMessage(copied ? "Snippet copied." : "Clipboard unavailable; select the command manually.");
    onToast?.(copied ? "Snippet copied." : "Clipboard unavailable.");
  };

  return (
    <section class="snippet-vault oc-body" aria-label="Snippet Vault">
      <header class="sheet-header">
        <h2>Snippet Vault</h2>
      </header>
      <div class="sovereign-fields snippet-variables">
        <label>
          Package ({"{{pkg}}"})
          <input
            aria-label="Package variable"
            type="text"
            value={pkg}
            autoComplete="off"
            spellcheck={false}
            onInput={(event) => setPkg(event.currentTarget.value)}
          />
        </label>
        <label>
          Port ({"{{port}}"})
          <input
            aria-label="Port variable"
            type="text"
            inputMode="numeric"
            value={port}
            autoComplete="off"
            onInput={(event) => setPort(event.currentTarget.value)}
          />
        </label>
      </div>
      <form
        class="snippet-form"
        onSubmit={(event) => {
          event.preventDefault();
          saveForm();
        }}
      >
        <label>
          Snippet title
          <input
            aria-label="Snippet title"
            type="text"
            value={title}
            maxLength={MAX_TITLE_LENGTH}
            autoComplete="off"
            onInput={(event) => setTitle(event.currentTarget.value)}
          />
        </label>
        <label>
          Command template
          <textarea
            aria-label="Snippet template"
            value={template}
            rows={3}
            spellcheck={false}
            placeholder="adb shell pm install -r {{pkg}}"
            onInput={(event) => setTemplate(event.currentTarget.value)}
          />
        </label>
        <div class="prompt-pack">
          <button type="submit" class="sovereign-chip">
            {editingId ? "Update snippet" : "Save snippet"}
          </button>
          {editingId && (
            <button
              type="button"
              class="sovereign-chip"
              onClick={() => {
                resetForm();
                setError("");
                setMessage("");
              }}
            >
              Cancel edit
            </button>
          )}
        </div>
      </form>
      {error && <div role="alert">{error}</div>}
      {message && <div role="status">{message}</div>}
      <ul class="skill-cards snippet-list">
        {snippets.map((snippet) => {
          const rendered = preview(snippet);
          return (
            <li key={snippet.id} class="snippet-card">
              <strong>{snippet.title}</strong>
              <code>{snippet.template}</code>
              {rendered.command !== undefined ? (
                <pre class="snippet-preview">{rendered.command}</pre>
              ) : (
                <small class="snippet-error">{rendered.error}</small>
              )}
              <div class="prompt-pack">
                <button
                  type="button"
                  class="sovereign-chip"
                  disabled={rendered.command === undefined}
                  onClick={() => void useSnippet(snippet)}
                >
                  Use
                </button>
                <button type="button" class="sovereign-chip" onClick={() => startEdit(snippet)}>
                  Edit
                </button>
                <button
                  type="button"
                  class="sovereign-chip"
                  onClick={() => removeSnippet(snippet.id)}
                >
                  Delete
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      {!snippets.length && <p class="sheet-empty">No snippets yet.</p>}
    </section>
  );
}
