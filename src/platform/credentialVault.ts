import type { KvStore } from "./kvStore";

export type VaultStorage = Pick<KvStore, "get" | "set" | "delete" | "keys">;
export type VaultMode = "memory" | "aes-gcm" | "plaintext-adapter";
type Ciphertext = { version: 1; iv: number[]; bytes: number[] };

const PREFIX = "credential-vault:v1:";
const encoder = new TextEncoder();

export async function generateVaultKey(crypto = globalThis.crypto): Promise<CryptoKey> {
  if (!crypto?.subtle) throw new Error("Web Crypto is unavailable.");
  try {
    return await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
  } catch {
    throw new Error("Credential key generation failed.");
  }
}

export async function encryptVaultSecret(
  crypto: Crypto,
  key: CryptoKey,
  scope: string,
  secret: string,
): Promise<Ciphertext> {
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(scope) },
      key,
      encoder.encode(secret),
    );
    return { version: 1, iv: [...iv], bytes: [...new Uint8Array(bytes)] };
  } catch {
    throw new Error("Credential encryption failed.");
  }
}

export async function decryptVaultSecret(
  crypto: Crypto,
  key: CryptoKey,
  scope: string,
  ciphertext: unknown,
): Promise<string> {
  try {
    const record = ciphertext as Partial<Ciphertext> | null;
    if (
      record?.version !== 1 ||
      !isByteArray(record.iv, 12) ||
      !isByteArray(record.bytes) ||
      record.bytes.length < 16
    )
      throw new Error();
    const value = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: Uint8Array.from(record.iv), additionalData: encoder.encode(scope) },
      key,
      Uint8Array.from(record.bytes),
    );
    return new TextDecoder("utf-8", { fatal: true }).decode(value);
  } catch {
    throw new Error("Credential decryption failed.");
  }
}

function isByteArray(value: unknown, length?: number): value is number[] {
  return (
    Array.isArray(value) &&
    (length === undefined || value.length === length) &&
    value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
  );
}

export class CredentialVault {
  #storage?: VaultStorage;
  #crypto?: Crypto;
  #key?: CryptoKey;
  #mode: VaultMode;
  #memory = new Map<string, string>();
  #pending: Promise<unknown> = Promise.resolve();

  constructor(options: { storage?: VaultStorage; key?: CryptoKey; crypto?: Crypto | null } = {}) {
    this.#storage = options.storage;
    this.#crypto = options.crypto === null ? undefined : (options.crypto ?? globalThis.crypto);
    this.#key = options.key;
    this.#mode = !this.#storage
      ? "memory"
      : this.#key && this.#crypto?.subtle
        ? "aes-gcm"
        : "plaintext-adapter";
  }

  get mode(): VaultMode {
    return this.#mode;
  }

  get plaintextAdapterFallback(): boolean {
    return this.#mode === "plaintext-adapter";
  }

  get(providerId: string): Promise<string | undefined> {
    return this.#serial(async () => {
      const scope = this.#scope(providerId);
      if (!this.#storage) return this.#memory.get(scope);
      const record = await this.#storage.get(scope);
      if (record == null) return undefined;
      if (this.#mode === "aes-gcm")
        return decryptVaultSecret(this.#crypto!, this.#key!, scope, record);
      if (typeof record !== "string") throw new Error();
      return record;
    });
  }

  set(providerId: string, secret: string): Promise<void> {
    return this.#serial(async () => {
      const scope = this.#scope(providerId);
      if (!secret) throw new Error();
      if (!this.#storage) {
        this.#memory.set(scope, secret);
        return;
      }
      const value =
        this.#mode === "aes-gcm"
          ? await encryptVaultSecret(this.#crypto!, this.#key!, scope, secret)
          : secret;
      await this.#storage.set(scope, value);
    });
  }

  /** Export only fixed metadata. IDs, bytes, adapter errors, and secret values never enter it. */
  exportRedacted(): Promise<{
    mode: VaultMode;
    plaintextAdapterFallback: boolean;
    providerCount: number;
  }> {
    return this.#serial(async () => ({
      mode: this.#mode,
      plaintextAdapterFallback: this.plaintextAdapterFallback,
      providerCount: (await this.#keys()).length,
    }));
  }

  wipeProvider(providerId: string): Promise<void> {
    return this.#serial(async () => {
      const scope = this.#scope(providerId);
      if (this.#storage) await this.#storage.delete(scope);
      else this.#memory.delete(scope);
    });
  }

  wipeAll(): Promise<void> {
    return this.#serial(async () => {
      if (!this.#storage) {
        this.#memory.clear();
        return;
      }
      const storage = this.#storage;
      const results = await Promise.allSettled(
        (await this.#keys()).map(async (key) => storage.delete(key)),
      );
      if (results.some(({ status }) => status === "rejected")) throw new Error();
    });
  }

  #scope(providerId: string): string {
    if (typeof providerId !== "string" || !providerId.trim()) throw new Error();
    return PREFIX + providerId;
  }

  async #keys(): Promise<string[]> {
    if (!this.#storage) return [...this.#memory.keys()];
    return (await this.#storage.keys()).filter((key) => key.startsWith(PREFIX));
  }

  #serial<T>(action: () => Promise<T>): Promise<T> {
    const result = this.#pending.then(action).catch(() => {
      throw new Error("Credential vault operation failed.");
    });
    this.#pending = result.catch(() => {});
    return result;
  }
}
