import { useEffect, useRef, useState } from "preact/hooks";

export const MEMORY_FILES = ["MEMORY.md", "USER.md", "TASTE.md"] as const;
type MemoryFile = (typeof MEMORY_FILES)[number];
type Document = { original: string; draft: string };

export function MemoryEditor({
  read,
  save,
}: {
  read: (file: MemoryFile) => Promise<string>;
  save: (file: MemoryFile, text: string) => Promise<"buffer" | "disk">;
}) {
  const [file, setFile] = useState<MemoryFile>("MEMORY.md");
  const [docs, setDocs] = useState<Partial<Record<MemoryFile, Document | null>>>({});
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  const editor = useRef<HTMLTextAreaElement>(null);
  const current = docs[file];
  const needle = query.trim().toLowerCase();

  useEffect(() => {
    let live = true;
    for (const name of MEMORY_FILES) {
      void read(name).then(
        (text) => {
          if (live) setDocs((docs) => ({ ...docs, [name]: { original: text, draft: text } }));
        },
        () => {
          if (live) setDocs((docs) => ({ ...docs, [name]: null }));
        },
      );
    }
    return () => {
      live = false;
    };
  }, [read]);

  const saveCurrent = async () => {
    if (!current || saving) return;
    setSaving(true);
    setStatus("");
    try {
      const target = await save(file, current.draft);
      setDocs((docs) => ({
        ...docs,
        [file]: { original: current.draft, draft: docs[file]?.draft ?? current.draft },
      }));
      setStatus(target === "buffer" ? `${file} updated in the editor buffer.` : `${file} saved.`);
    } catch {
      setStatus(`Could not save ${file}.`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class="memory-editor">
      <input
        aria-label="Search memory files"
        type="search"
        value={query}
        onInput={(event) => setQuery(event.currentTarget.value)}
      />
      <div class="prompt-pack" role="tablist" aria-label="Memory files">
        {MEMORY_FILES.map((name) => {
          const matches = needle && docs[name]?.draft.toLowerCase().includes(needle);
          return (
            <button
              key={name}
              type="button"
              class="sovereign-chip"
              role="tab"
              aria-selected={file === name}
              onClick={() => {
                setFile(name);
                setStatus("");
              }}
            >
              {name}
              {matches ? " • Match" : ""}
            </button>
          );
        })}
      </div>
      {current ? (
        <>
          <textarea
            ref={editor}
            aria-label={file}
            value={current.draft}
            onInput={(event) => {
              const draft = event.currentTarget.value;
              setDocs((docs) => ({ ...docs, [file]: { ...current, draft } }));
            }}
          />
          <div class="prompt-pack">
            {needle && current.draft.toLowerCase().includes(needle) && (
              <button
                class="sovereign-chip"
                type="button"
                onClick={() => {
                  const field = editor.current;
                  if (!field) return;
                  const text = current.draft.toLowerCase();
                  const index = text.indexOf(needle, field.selectionEnd);
                  const start = index < 0 ? text.indexOf(needle) : index;
                  field.focus();
                  field.setSelectionRange(start, start + needle.length);
                }}
              >
                Find next
              </button>
            )}
            <button
              class="sovereign-chip"
              type="button"
              disabled={saving || current.original === current.draft}
              onClick={() => void saveCurrent()}
            >
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
        </>
      ) : (
        <p role="status">{current === null ? `Could not read ${file}.` : `Loading ${file}…`}</p>
      )}
      {status && <p role="status">{status}</p>}
    </div>
  );
}
