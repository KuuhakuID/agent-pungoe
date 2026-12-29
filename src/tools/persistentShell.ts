import { shellQuote } from "./scopedStorageBridge";

const SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertSessionName(name: string): string {
  if (typeof name !== "string" || !SESSION_NAME.test(name))
    throw new Error(
      "Use 1-64 letters, digits, dots, dashes or underscores for the shell session name.",
    );
  return name;
}

function assertPath(value: string, label: string): string {
  if (typeof value !== "string" || !value || value.includes("\0"))
    throw new Error(`${label} must be a non-empty path without NUL bytes.`);
  return value;
}

function assertEnvName(name: string): string {
  if (typeof name !== "string" || !ENV_NAME.test(name))
    throw new Error("Environment variable names must start with a letter or underscore.");
  return name;
}

function assertEnvValue(value: string): string {
  if (typeof value !== "string" || value.includes("\0"))
    throw new Error("Environment variable values must be strings without NUL bytes.");
  return value;
}

function venvBase(path: string): string {
  return path === "/" ? "" : path.replace(/\/+$/, "");
}

export type PersistentShellOptions = {
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  venv?: string;
};

export type PersistentShellState = {
  readonly name: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly venv?: string;
};

/**
 * Tracks shell state (cwd, exported variables and an optional Python virtualenv)
 * in JS and re-applies it to every POSIX `sh` command. Acode Terminal commands do
 * not share a shell process, so the prefix is what makes state persist.
 */
export class PersistentShell {
  readonly name: string;
  #initialCwd: string;
  #initialEnv: Map<string, string>;
  #initialVenv: string | undefined;
  #cwd: string;
  #env: Map<string, string>;
  #venv: string | undefined;
  #disposed = false;

  constructor(name: string, options: PersistentShellOptions = {}) {
    this.name = assertSessionName(name);
    const cwd = assertPath(options.cwd ?? "/", "Shell cwd");
    const env = new Map<string, string>();
    if (options.env) {
      for (const [key, value] of Object.entries(options.env)) {
        env.set(assertEnvName(key), assertEnvValue(value));
      }
    }
    const venv =
      options.venv === undefined ? undefined : assertPath(options.venv, "Virtualenv path");
    this.#initialCwd = cwd;
    this.#initialEnv = new Map(env);
    this.#initialVenv = venv;
    this.#cwd = cwd;
    this.#env = new Map(env);
    this.#venv = venv;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  get cwd(): string {
    this.#ensureActive();
    return this.#cwd;
  }

  get venv(): string | undefined {
    this.#ensureActive();
    return this.#venv;
  }

  get env(): Readonly<Record<string, string>> {
    this.#ensureActive();
    return Object.freeze(Object.fromEntries(this.#env));
  }

  setCwd(path: string): this {
    this.#ensureActive();
    this.#cwd = assertPath(path, "Shell cwd");
    return this;
  }

  cd(path: string): this {
    return this.setCwd(path);
  }

  setEnv(name: string, value: string): this;
  setEnv(values: Readonly<Record<string, string>>): this;
  setEnv(nameOrValues: string | Readonly<Record<string, string>>, value?: string): this {
    this.#ensureActive();
    if (typeof nameOrValues === "string") {
      assertEnvName(nameOrValues);
      if (typeof value !== "string") throw new Error("An environment value is required.");
      this.#env.set(nameOrValues, assertEnvValue(value));
      return this;
    }
    if (!nameOrValues || typeof nameOrValues !== "object")
      throw new Error("Provide an environment name and value.");
    for (const [key, item] of Object.entries(nameOrValues)) {
      this.#env.set(assertEnvName(key), assertEnvValue(item));
    }
    return this;
  }

  unsetEnv(name: string): this {
    this.#ensureActive();
    this.#env.delete(assertEnvName(name));
    return this;
  }

  setVenv(path: string | undefined): this {
    this.#ensureActive();
    this.#venv = path === undefined ? undefined : assertPath(path, "Virtualenv path");
    return this;
  }

  activateVenv(path: string): this {
    return this.setVenv(path);
  }

  deactivateVenv(): this {
    return this.setVenv(undefined);
  }

  snapshot(): PersistentShellState {
    this.#ensureActive();
    const state: PersistentShellState = {
      name: this.name,
      cwd: this.#cwd,
      env: this.env,
    };
    return this.#venv === undefined ? state : { ...state, venv: this.#venv };
  }

  buildCommand(command: string): string {
    this.#ensureActive();
    if (typeof command !== "string" || !command.trim()) throw new Error("Command cannot be empty.");
    if (command.includes("\0")) throw new Error("Command cannot contain NUL bytes.");
    const body = command.replace(/\r\n?/g, "\n");
    return `${this.#statePrefix()} && {\n${body}\n}`;
  }

  reset(): this {
    this.#ensureActive();
    this.#cwd = this.#initialCwd;
    this.#env = new Map(this.#initialEnv);
    this.#venv = this.#initialVenv;
    return this;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#env.clear();
    this.#venv = undefined;
  }

  #ensureActive(): void {
    if (this.#disposed) throw new Error(`Shell session ${this.name} is disposed.`);
  }

  #statePrefix(): string {
    const steps = [`cd -- ${shellQuote(this.#cwd)}`];
    const entries = [...this.#env.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [key, value] of entries) {
      steps.push(`export ${key}=${shellQuote(value)}`);
    }
    if (this.#venv !== undefined) {
      // POSIX `.` loads activate when present; otherwise set the same core variables directly.
      const base = venvBase(this.#venv);
      const activate = shellQuote(`${base}/bin/activate`);
      const directory = shellQuote(base || "/");
      steps.push(
        `if [ -f ${activate} ]; then . ${activate}; else VIRTUAL_ENV=${directory}; export VIRTUAL_ENV; PATH="$VIRTUAL_ENV/bin:$PATH"; export PATH; fi`,
      );
    }
    return steps.join(" && ");
  }
}

export class PersistentShellStore {
  #sessions = new Map<string, PersistentShell>();

  open(name: string, options: PersistentShellOptions = {}): PersistentShell {
    const key = assertSessionName(name);
    const existing = this.#sessions.get(key);
    if (existing) return existing;
    const session = new PersistentShell(key, options);
    this.#sessions.set(key, session);
    return session;
  }

  get(name: string): PersistentShell | undefined {
    return this.#sessions.get(name);
  }

  require(name: string): PersistentShell {
    const session = this.#sessions.get(name);
    if (!session) throw new Error(`No persistent shell session named ${name}.`);
    return session;
  }

  list(): string[] {
    return [...this.#sessions.keys()].sort();
  }

  reset(name: string): boolean {
    const session = this.#sessions.get(name);
    if (!session) return false;
    session.reset();
    return true;
  }

  dispose(name: string): boolean {
    const session = this.#sessions.get(name);
    if (!session) return false;
    session.dispose();
    return this.#sessions.delete(name);
  }

  disposeAll(): void {
    for (const session of this.#sessions.values()) session.dispose();
    this.#sessions.clear();
  }
}

export const persistentShellStore = new PersistentShellStore();

export function createPersistentShell(
  name: string,
  options: PersistentShellOptions = {},
): PersistentShell {
  return new PersistentShell(name, options);
}

export { PersistentShell as PersistentShellSession };
