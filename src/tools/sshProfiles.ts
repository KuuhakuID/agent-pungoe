import { shellQuote } from "./scopedStorageBridge";

export const SSH_KEY_ONLY_OPTIONS = Object.freeze([
  "-o",
  "BatchMode=yes",
  "-o",
  "PasswordAuthentication=no",
  "-o",
  "KbdInteractiveAuthentication=no",
  "-o",
  "PreferredAuthentications=publickey",
  "-o",
  "PubkeyAuthentication=yes",
] as const);

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const USER_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const HOSTNAME =
  /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const IPV6 = /^[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}$/;
const IDENTITY_FILE = /^(?:~\/|\/|\.\/)[A-Za-z0-9 ._/+~-]+$/;
const FORBIDDEN_FIELD = /password|passphrase|passwd|secret|token|private[_-]?key|api[_-]?key/i;

export type SshProfileInput = {
  name: string;
  host: string;
  user: string;
  port?: number;
  identityFile?: string;
};

export type SshProfile = {
  readonly name: string;
  readonly host: string;
  readonly user: string;
  readonly port: number;
  readonly identityFile?: string;
};

export type SafeSshProfile = {
  readonly name: string;
  readonly host: string;
  readonly user: string;
  readonly port: number;
  readonly auth: "publickey";
  readonly identityFile?: "[redacted]";
};

function assertNoSecretFields(input: unknown): void {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Provide an SSH profile object.");
  for (const key of Object.keys(input as Record<string, unknown>)) {
    if (FORBIDDEN_FIELD.test(key))
      throw new Error("SSH profiles are key-only; passwords and secrets are not stored.");
  }
}

export function validateSshProfileName(name: string): string {
  if (typeof name !== "string" || !PROFILE_NAME.test(name))
    throw new Error(
      "Use 1-64 letters, digits, dots, dashes or underscores for the SSH profile name.",
    );
  return name;
}

export function validateSshHost(host: string): string {
  if (typeof host !== "string") throw new Error("Use a valid SSH host (hostname or IP address).");
  const value = host.trim();
  if (!value) throw new Error("Use a valid SSH host (hostname or IP address).");
  if (value.startsWith("-") || value.includes("@"))
    throw new Error("Use a valid SSH host without a user prefix or leading dash.");
  if (value.includes(":")) {
    if (!IPV6.test(value) || value.includes(":::") || (value.match(/::/g) ?? []).length > 1)
      throw new Error("Use a valid SSH host (hostname or IP address).");
    return value;
  }
  if (!HOSTNAME.test(value)) throw new Error("Use a valid SSH host (hostname or IP address).");
  if (
    /^(?:\d{1,3}\.){3}\d{1,3}$/.test(value) &&
    value.split(".").some((octet) => Number(octet) > 255)
  )
    throw new Error("Use a valid SSH host (hostname or IP address).");
  return value;
}

export function validateSshUser(user: string): string {
  if (typeof user !== "string" || !USER_NAME.test(user))
    throw new Error("Use a valid SSH user name (letters, digits, dots, dashes, underscores).");
  return user;
}

export function validateSshPort(port: number | undefined): number {
  const value = port ?? 22;
  if (!Number.isInteger(value) || value < 1 || value > 65535)
    throw new Error("SSH port must be a whole number from 1 to 65535.");
  return value;
}

function validateIdentityFile(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  if (
    typeof path !== "string" ||
    !path ||
    path.length > 4096 ||
    !IDENTITY_FILE.test(path) ||
    path.split("/").includes("..")
  )
    throw new Error("Use an absolute, ~/ or ./ SSH identity file path without shell syntax.");
  return path;
}

export function normalizeSshProfile(input: SshProfileInput): SshProfile {
  assertNoSecretFields(input);
  const name = validateSshProfileName(input.name);
  const host = validateSshHost(input.host);
  const user = validateSshUser(input.user);
  const port = validateSshPort(input.port);
  const identityFile = validateIdentityFile(input.identityFile);
  return Object.freeze({
    name,
    host,
    user,
    port,
    ...(identityFile === undefined ? {} : { identityFile }),
  });
}

export function buildSshCommand(
  input: SshProfileInput | SshProfile,
  remoteCommand?: string,
): string {
  const profile = normalizeSshProfile(input);
  if (remoteCommand !== undefined) {
    if (typeof remoteCommand !== "string" || !remoteCommand.trim())
      throw new Error("Remote command cannot be empty.");
    if (remoteCommand.includes("\0")) throw new Error("Remote command cannot contain NUL bytes.");
  }
  const parts = [
    "ssh",
    ...SSH_KEY_ONLY_OPTIONS,
    "-o",
    "ConnectTimeout=10",
    "-p",
    String(profile.port),
  ];
  if (profile.identityFile !== undefined) {
    parts.push("-i", shellQuote(profile.identityFile), "-o", "IdentitiesOnly=yes");
  }
  parts.push(shellQuote(`${profile.user}@${profile.host}`));
  if (remoteCommand !== undefined) parts.push(shellQuote(remoteCommand));
  return parts.join(" ");
}

export class SshProfileStore {
  #profiles = new Map<string, SshProfile>();

  constructor(initial?: readonly SshProfileInput[]) {
    if (initial) for (const profile of initial) this.add(profile);
  }

  add(input: SshProfileInput): SshProfile {
    const profile = normalizeSshProfile(input);
    if (this.#profiles.has(profile.name))
      throw new Error(`SSH profile already exists: ${profile.name}`);
    this.#profiles.set(profile.name, profile);
    return profile;
  }

  upsert(input: SshProfileInput): SshProfile {
    const profile = normalizeSshProfile(input);
    this.#profiles.set(profile.name, profile);
    return profile;
  }

  get(name: string): SshProfile | undefined {
    return this.#profiles.get(name);
  }

  list(): SshProfile[] {
    return [...this.#profiles.values()].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  }

  remove(name: string): boolean {
    return this.#profiles.delete(name);
  }

  clear(): void {
    this.#profiles.clear();
  }

  buildCommand(name: string, remoteCommand?: string): string {
    const profile = this.#profiles.get(name);
    if (!profile) throw new Error(`Unknown SSH profile: ${name}`);
    return buildSshCommand(profile, remoteCommand);
  }

  redacted(): SafeSshProfile[] {
    return redactSshProfiles(this.list());
  }
}

export function redactSshProfiles(profiles: readonly unknown[]): SafeSshProfile[] {
  const output: SafeSshProfile[] = [];
  const sanitize = (value: unknown): string => {
    if (typeof value !== "string") return "";
    let clean = "";
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (code <= 0x1f || code === 0x7f) continue;
      clean += value[index];
    }
    return clean.trim().slice(0, 253);
  };
  for (const raw of profiles) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    const name = sanitize(record.name);
    const host = sanitize(record.host);
    const user = sanitize(record.user);
    const port =
      typeof record.port === "number" &&
      Number.isInteger(record.port) &&
      record.port >= 1 &&
      record.port <= 65535
        ? record.port
        : 22;
    if (!name && !host && !user) continue;
    const identityFile = record.identityFile === undefined ? undefined : "[redacted]";
    output.push(
      Object.freeze({
        name: name || "redacted",
        host: host || "redacted",
        user: user || "redacted",
        port,
        auth: "publickey" as const,
        ...(identityFile === undefined ? {} : { identityFile: identityFile as "[redacted]" }),
      }),
    );
  }
  return output;
}
