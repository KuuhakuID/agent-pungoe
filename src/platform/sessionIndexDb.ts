import { idbRequest, idbTransaction } from "./idbFileSystem";

export type SessionMetadata = {
  id: string;
  title: string;
  updatedAt: number;
  workspaceId: string;
  messageCount: number;
};

const store = "sessions";

/** Rebuildable metadata only. Never open or migrate the authoritative chat database. */
export class SessionIndexDb {
  private readonly rows = new Map<string, SessionMetadata>();
  private readonly ready: Promise<void>;
  private db?: IDBDatabase;

  constructor(name = "id.kuuhakuid.pungoe.session-index") {
    this.ready = this.open(name).catch(() => this.close());
  }

  private async open(name: string) {
    if (typeof indexedDB === "undefined") return;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      let blocked = false;
      request.onupgradeneeded = () => request.result.createObjectStore(store, { keyPath: "id" });
      request.onblocked = () => {
        blocked = true;
        reject(new Error("Session index is blocked"));
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => (blocked ? request.result.close() : resolve(request.result));
    });
    this.db = db;
    db.onversionchange = () => this.close();
    const rows = await idbTransaction(db, [store], "readonly", (tx) =>
      idbRequest<SessionMetadata[]>(tx.objectStore(store).getAll()),
    );
    for (const row of rows) this.rows.set(row.id, row);
  }

  close() {
    this.db?.close();
    this.db = undefined;
  }

  async list(workspaceId?: string) {
    await this.ready;
    return [...this.rows.values()]
      .filter((row) => workspaceId === undefined || row.workspaceId === workspaceId)
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      .map((row) => ({ ...row }));
  }

  async get(id: string) {
    await this.ready;
    const row = this.rows.get(id);
    return row && { ...row };
  }

  async upsert({ id, title, updatedAt, workspaceId, messageCount }: SessionMetadata) {
    await this.ready;
    const row = { id, title, updatedAt, workspaceId, messageCount };
    this.rows.set(id, row);
    await this.persist((s) => s.put(row));
  }

  async remove(id: string) {
    await this.ready;
    this.rows.delete(id);
    await this.persist((s) => s.delete(id));
  }

  private async persist<T>(write: (store: IDBObjectStore) => IDBRequest<T>) {
    if (!this.db) return;
    try {
      await idbTransaction(this.db, [store], "readwrite", (tx) =>
        idbRequest(write(tx.objectStore(store))),
      );
    } catch {
      // Quota or permission loss. Keep the hydrated map usable for this instance.
      this.close();
    }
  }
}
