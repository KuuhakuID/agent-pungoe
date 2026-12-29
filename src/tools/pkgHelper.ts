import { shellQuote } from "./scopedStorageBridge";

export const PACKAGE_MANAGERS = ["apk", "npm", "pnpm", "pip", "cargo"] as const;
export type PackageManager = (typeof PACKAGE_MANAGERS)[number];

export const PACKAGE_ACTIONS = ["add", "install", "remove", "update", "list"] as const;
export type PackageAction = (typeof PACKAGE_ACTIONS)[number];

export type PackageCommandInput = {
  manager: PackageManager;
  action: PackageAction;
  packages?: readonly string[];
  dryRun?: boolean;
  cwd?: string;
};

export type PackageCommandPlan = {
  readonly manager: PackageManager;
  readonly action: PackageAction;
  readonly argv: readonly string[];
  readonly packages: readonly string[];
  readonly command: string;
  readonly preview: string;
  readonly dryRun: boolean;
  readonly lockfilePreserving: boolean;
};

const PACKAGE_NAME_PATTERNS: Record<PackageManager, RegExp> = {
  // Alpine package names plus optional =version-release.
  apk: /^[a-z0-9][a-z0-9+_.-]*(?:=[0-9A-Za-z._:-]+)?$/,
  // npm/pnpm names, optional @scope/ and optional @version or dist-tag.
  npm: /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9._+-]+)?$/,
  pnpm: /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9._+-]+)?$/,
  // pip distribution name plus optional ==version.
  pip: /^[A-Za-z0-9][A-Za-z0-9._-]*(?:==[A-Za-z0-9._+-]+)?$/,
  // Cargo crate name plus optional @version.
  cargo: /^[A-Za-z][A-Za-z0-9_-]*(?:@[A-Za-z0-9._+-]+)?$/,
};

export function validatePackageName(manager: PackageManager, name: string): boolean {
  if (typeof name !== "string" || !name || name.length > 214) return false;
  if (name.includes("..") || name.includes("//")) return false;
  return PACKAGE_NAME_PATTERNS[manager].test(name);
}

export const isValidPackageName = validatePackageName;

function assertPackage(manager: PackageManager, name: string): string {
  if (!validatePackageName(manager, name))
    throw new Error(`Invalid ${manager} package name: ${JSON.stringify(name).slice(0, 80)}.`);
  return name;
}

function assertManager(manager: PackageManager): PackageManager {
  if (!PACKAGE_MANAGERS.includes(manager)) throw new Error("Unsupported package manager.");
  return manager;
}

function assertAction(action: PackageAction): PackageAction {
  if (!PACKAGE_ACTIONS.includes(action)) throw new Error("Unsupported package action.");
  return action;
}

function assertCwd(cwd: string | undefined): string | undefined {
  if (cwd === undefined) return undefined;
  if (typeof cwd !== "string" || !cwd || cwd.includes("\0"))
    throw new Error("Working directory must be a non-empty path without NUL bytes.");
  return cwd;
}

function buildArgv(
  manager: PackageManager,
  action: PackageAction,
  packages: readonly string[],
): { argv: string[]; lockfilePreserving: boolean } {
  const withPackages = packages.length > 0;
  switch (manager) {
    case "apk":
      switch (action) {
        case "add":
        case "install":
          if (!withPackages) throw new Error("apk add requires at least one package.");
          return { argv: ["apk", "add", "--no-cache", ...packages], lockfilePreserving: false };
        case "remove":
          if (!withPackages) throw new Error("apk del requires at least one package.");
          return { argv: ["apk", "del", ...packages], lockfilePreserving: false };
        case "update":
          return {
            argv: withPackages ? ["apk", "upgrade", ...packages] : ["apk", "update"],
            lockfilePreserving: false,
          };
        case "list":
          return { argv: ["apk", "info"], lockfilePreserving: false };
      }
      break;
    case "npm":
      switch (action) {
        case "install":
          // Sync without package names uses the lockfile instead of rewriting it.
          if (!withPackages) return { argv: ["npm", "ci"], lockfilePreserving: true };
          return {
            argv: ["npm", "install", "--no-audit", "--no-fund", ...packages],
            lockfilePreserving: false,
          };
        case "add":
          if (!withPackages) throw new Error("npm install requires at least one package.");
          return {
            argv: ["npm", "install", "--no-audit", "--no-fund", ...packages],
            lockfilePreserving: false,
          };
        case "remove":
          if (!withPackages) throw new Error("npm uninstall requires at least one package.");
          return { argv: ["npm", "uninstall", ...packages], lockfilePreserving: false };
        case "update":
          return { argv: ["npm", "update", ...packages], lockfilePreserving: false };
        case "list":
          return { argv: ["npm", "ls", "--depth=0"], lockfilePreserving: true };
      }
      break;
    case "pnpm":
      switch (action) {
        case "install":
          if (!withPackages)
            return { argv: ["pnpm", "install", "--frozen-lockfile"], lockfilePreserving: true };
          return { argv: ["pnpm", "add", ...packages], lockfilePreserving: false };
        case "add":
          if (!withPackages) throw new Error("pnpm add requires at least one package.");
          return { argv: ["pnpm", "add", ...packages], lockfilePreserving: false };
        case "remove":
          if (!withPackages) throw new Error("pnpm remove requires at least one package.");
          return { argv: ["pnpm", "remove", ...packages], lockfilePreserving: false };
        case "update":
          return { argv: ["pnpm", "update", ...packages], lockfilePreserving: false };
        case "list":
          return { argv: ["pnpm", "list", "--depth=0"], lockfilePreserving: true };
      }
      break;
    case "pip":
      switch (action) {
        case "install":
          if (!withPackages)
            return {
              argv: ["pip", "install", "--require-hashes", "--no-input", "-r", "requirements.txt"],
              lockfilePreserving: true,
            };
          return { argv: ["pip", "install", "--no-input", ...packages], lockfilePreserving: false };
        case "add":
          if (!withPackages) throw new Error("pip install requires at least one package.");
          return { argv: ["pip", "install", "--no-input", ...packages], lockfilePreserving: false };
        case "remove":
          if (!withPackages) throw new Error("pip uninstall requires at least one package.");
          return { argv: ["pip", "uninstall", "-y", ...packages], lockfilePreserving: false };
        case "update":
          if (!withPackages)
            throw new Error("pip install --upgrade requires at least one package.");
          return {
            argv: ["pip", "install", "--no-input", "--upgrade", ...packages],
            lockfilePreserving: false,
          };
        case "list":
          return { argv: ["pip", "list"], lockfilePreserving: true };
      }
      break;
    case "cargo":
      switch (action) {
        case "install":
          // cargo fetch --locked downloads per Cargo.lock without changing it.
          if (!withPackages)
            return { argv: ["cargo", "fetch", "--locked"], lockfilePreserving: true };
          return { argv: ["cargo", "add", ...packages], lockfilePreserving: false };
        case "add":
          if (!withPackages) throw new Error("cargo add requires at least one crate.");
          return { argv: ["cargo", "add", ...packages], lockfilePreserving: false };
        case "remove":
          if (!withPackages) throw new Error("cargo remove requires at least one crate.");
          return { argv: ["cargo", "remove", ...packages], lockfilePreserving: false };
        case "update":
          return {
            argv: ["cargo", "update", ...packages.flatMap((pkg) => ["-p", pkg])],
            lockfilePreserving: false,
          };
        case "list":
          return { argv: ["cargo", "tree", "--depth", "1"], lockfilePreserving: true };
      }
      break;
  }
  throw new Error("Unsupported package manager or action.");
}

/** Build a validated package-manager command; nothing is executed by this helper. */
export function buildPackageCommand(input: PackageCommandInput): PackageCommandPlan {
  const manager = assertManager(input.manager);
  const action = assertAction(input.action);
  const packages = (input.packages ?? []).map((name) => assertPackage(manager, name));
  const { argv, lockfilePreserving } = buildArgv(manager, action, packages);
  const cwd = assertCwd(input.cwd);
  const executable = argv.join(" ");
  const command = cwd === undefined ? executable : `cd -- ${shellQuote(cwd)} && ${executable}`;
  const dryRun = Boolean(input.dryRun);
  return {
    manager,
    action,
    argv: Object.freeze([...argv]),
    packages: Object.freeze([...packages]),
    command,
    preview: dryRun ? `DRY RUN (not executed): ${command}` : command,
    dryRun,
    lockfilePreserving,
  };
}
