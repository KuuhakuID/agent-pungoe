// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  ENV_DOCTOR_CHECKS,
  buildEnvDoctorCommands,
  buildEnvDoctorScript,
  parseEnvDoctorOutput,
} from "../src/tools/envDoctor";
import {
  GitHubActionsClient,
  assertGitHubApiUrl,
  buildJobLogsApiUrl,
  buildLogExcerptUrl,
  buildRunsUrl,
  buildRunLogsApiUrl,
  buildJobsUrl,
  extractFailedJobs,
  parseRepoSlug,
  parseWorkflowJobs,
  parseWorkflowRuns,
  type GitHubActionsFetch,
} from "../src/tools/ghActions";
import { PersistentShell, PersistentShellStore } from "../src/tools/persistentShell";
import { buildPackageCommand, validatePackageName } from "../src/tools/pkgHelper";
import {
  buildPortConflictCheckCommand,
  buildPreviewCommand,
  buildPreviewPlan,
  buildPreviewStartCommand,
  buildPreviewStopCommand,
  buildPreviewUrl,
  buildPreviewStatusCommand,
  parsePreviewPid,
  validatePreviewHost,
  validatePreviewPort,
} from "../src/tools/previewServer";
import {
  LF_CHECK_COMMAND,
  PREFLIGHT_CHECKLIST,
  buildReleaseTagPreview,
  bumpSemver,
  createPreflightChecklist,
  draftChangelogEntry,
  formatPreflightChecklist,
  parseSemver,
} from "../src/tools/releaseAssistant";
import { shellQuote } from "../src/tools/scopedStorageBridge";
import {
  SshProfileStore,
  buildSshCommand,
  normalizeSshProfile,
  redactSshProfiles,
  validateSshHost,
  validateSshPort,
  validateSshProfileName,
  validateSshUser,
} from "../src/tools/sshProfiles";
import {
  SNIPPET_VAULT_STORAGE_KEY,
  SnippetVault,
  clearSnippets,
  createSnippet,
  deleteSnippet,
  getSnippet,
  listSnippets,
  renderSnippetTemplate,
  updateSnippet,
  validateSnippetTemplate,
} from "../src/ui/SnippetVault";
import {
  SnippetVault as SidecarSnippetVault,
  renderSnippetTemplate as sidecarRenderSnippetTemplate,
} from "../src/ui/sidecars/sovereignPanelsRuntime";

const root = document.createElement("div");
document.body.append(root);

afterEach(() => {
  act(() => render(null, root));
  root.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function typeInto(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("#65 SnippetVault", () => {
  test("renders supported placeholders and rejects unsafe values and malformed templates", () => {
    expect(
      renderSnippetTemplate("adb -s {{port}} shell pm install -r {{pkg}}", {
        pkg: "com.example.app",
        port: 5555,
      }),
    ).toBe("adb -s 5555 shell pm install -r com.example.app");
    expect(renderSnippetTemplate("npm view {{pkg}} --json", { pkg: "@scope/pkg-name" })).toBe(
      "npm view @scope/pkg-name --json",
    );
    expect(renderSnippetTemplate("echo {{pkg}} {{pkg}}", { pkg: "pkg" })).toBe("echo pkg pkg");
    expect(renderSnippetTemplate("echo ok\r\necho more")).toBe("echo ok\necho more");
    expect(validateSnippetTemplate("curl http://localhost:{{port}}/{{pkg}}")).toEqual({
      valid: true,
      variables: ["port", "pkg"],
    });

    expect(() => renderSnippetTemplate("echo {{port}}", {})).toThrow("Missing snippet variable");
    for (const badPkg of [
      "foo; rm -rf /",
      "foo'bar",
      'foo"bar',
      "<script>alert(1)</script>",
      "foo bar",
      "--force",
      "../etc",
      "http://evil.test",
      "a/b",
      "pkg&&id",
      "pkg$(id)",
      "pkg`id`",
      "pkg\nnext",
    ]) {
      expect(() => renderSnippetTemplate("echo {{pkg}}", { pkg: badPkg })).toThrow(
        "Invalid {{pkg}}",
      );
    }
    for (const badPort of ["0", "65536", "abc", "5173;id", "-1", "12.5", "<b>80</b>"]) {
      expect(() => renderSnippetTemplate("curl :{{port}}", { port: badPort })).toThrow(
        "Invalid {{port}}",
      );
    }
    for (const badTemplate of [
      "",
      "echo {{pkg",
      "echo pkg}}",
      "echo {{token}}",
      "echo {{}}",
      "echo {{pkg-name}}",
      "echo \0",
    ]) {
      expect(() => renderSnippetTemplate(badTemplate, { pkg: "pkg" })).toThrow();
      expect(validateSnippetTemplate(badTemplate).valid).toBe(false);
    }
  });

  test("persists localStorage CRUD and recovers from corrupt or invalid entries", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const created = createSnippet({
      title: "Install APK",
      template: "adb -s {{port}} install {{pkg}}",
    });
    expect(created).toMatchObject({
      title: "Install APK",
      template: "adb -s {{port}} install {{pkg}}",
      createdAt: 1_000,
      updatedAt: 1_000,
    });
    expect(listSnippets()).toEqual([created]);
    expect(getSnippet(created.id)).toEqual(created);
    expect(JSON.parse(localStorage.getItem(SNIPPET_VAULT_STORAGE_KEY) ?? "[]")).toHaveLength(1);

    vi.setSystemTime(2_000);
    const updated = updateSnippet(created.id, {
      title: "Install release APK",
      template: "echo {{pkg}}",
    });
    expect(updated).toMatchObject({
      id: created.id,
      title: "Install release APK",
      template: "echo {{pkg}}",
      createdAt: 1_000,
      updatedAt: 2_000,
    });
    expect(updateSnippet("missing", { title: "x" })).toBeUndefined();
    expect(deleteSnippet("missing")).toBe(false);
    expect(deleteSnippet(created.id)).toBe(true);
    expect(listSnippets()).toEqual([]);
    clearSnippets();
    expect(listSnippets()).toEqual([]);

    localStorage.setItem(SNIPPET_VAULT_STORAGE_KEY, "{not-json");
    expect(listSnippets()).toEqual([]);
    localStorage.setItem(
      SNIPPET_VAULT_STORAGE_KEY,
      JSON.stringify([
        { id: "ok", title: "Keep", template: "echo {{port}}", createdAt: 5, updatedAt: 6 },
        { id: "ok", title: "Duplicate", template: "echo duplicate", createdAt: 5, updatedAt: 6 },
        { id: "bad", title: "Bad", template: "echo {{unknown}}", createdAt: 5, updatedAt: 6 },
        { id: "", title: "Empty", template: "echo ok", createdAt: 5, updatedAt: 6 },
        "not-an-object",
      ]),
    );
    expect(listSnippets()).toEqual([
      { id: "ok", title: "Keep", template: "echo {{port}}", createdAt: 5, updatedAt: 6 },
    ]);
    expect(() => createSnippet({ title: "", template: "echo ok" })).toThrow(
      "Snippet title is required",
    );
    expect(() => createSnippet({ title: "x".repeat(121), template: "echo ok" })).toThrow(
      "120 characters",
    );
    expect(() => createSnippet({ title: "Bad", template: "echo {{nope}}" })).toThrow(
      "Unsupported snippet variable",
    );
  });

  test("is exported only through the panels sidecar and mounts a working CRUD UI", () => {
    expect(SidecarSnippetVault).toBe(SnippetVault);
    expect(sidecarRenderSnippetTemplate).toBe(renderSnippetTemplate);
    expect(readFileSync("src/ui/sidecars/sovereignPanelsRuntime.ts", "utf8")).toContain(
      "SnippetVault",
    );
    expect(readFileSync("src/main.ts", "utf8")).not.toContain("SnippetVault");

    const existing = createSnippet({
      title: "Install APK",
      template: "adb -s {{port}} install {{pkg}}",
    });
    const onUse = vi.fn();
    act(() =>
      render(
        h(SnippetVault, {
          initialVariables: { pkg: "com.example.app", port: "5555" },
          onUse,
        }),
        root,
      ),
    );
    expect(root.querySelector("section.snippet-vault")).toBeTruthy();
    expect(root.textContent).toContain("Install APK");
    expect(root.querySelector(".snippet-preview")?.textContent).toBe(
      "adb -s 5555 install com.example.app",
    );
    const useButton = [...root.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Use",
    )!;
    act(() => useButton.click());
    expect(onUse).toHaveBeenCalledWith("adb -s 5555 install com.example.app", existing);

    const portInput = root.querySelector<HTMLInputElement>('[aria-label="Port variable"]')!;
    act(() => typeInto(portInput, "bad"));
    expect(root.querySelector(".snippet-error")?.textContent).toContain("Invalid {{port}}");
    expect(
      [...root.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent === "Use",
      )?.disabled,
    ).toBe(true);
    act(() => typeInto(portInput, "4444"));

    const titleInput = root.querySelector<HTMLInputElement>('[aria-label="Snippet title"]')!;
    const templateInput = root.querySelector<HTMLTextAreaElement>(
      '[aria-label="Snippet template"]',
    )!;
    act(() => {
      typeInto(titleInput, '<script>alert("x")</script>');
      typeInto(templateInput, "echo {{pkg}}");
    });
    const form = root.querySelector<HTMLFormElement>("form.snippet-form")!;
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(root.textContent).toContain("Snippet saved.");
    expect(root.querySelector("script")).toBeNull();
    expect(listSnippets()).toHaveLength(2);
    expect(localStorage.getItem(SNIPPET_VAULT_STORAGE_KEY)).toContain("echo {{pkg}}");

    const firstCard = [...root.querySelectorAll<HTMLElement>(".snippet-card")].find((card) =>
      card.textContent?.includes("Install APK"),
    )!;
    const editButton = [...firstCard.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Edit",
    )!;
    act(() => editButton.click());
    expect(root.querySelector(".snippet-form button[type=submit]")?.textContent).toBe(
      "Update snippet",
    );
    const editTemplate = root.querySelector<HTMLTextAreaElement>(
      '[aria-label="Snippet template"]',
    )!;
    act(() => typeInto(editTemplate, "echo edited {{pkg}}"));
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(listSnippets().find((snippet) => snippet.id === existing.id)?.template).toBe(
      "echo edited {{pkg}}",
    );

    const deleteButton = [...firstCard.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Delete",
    )!;
    act(() => deleteButton.click());
    expect(getSnippet(existing.id)).toBeUndefined();
    expect(root.textContent).not.toContain("Install APK");
  });
});

describe("#66 persistentShell", () => {
  test("re-applies cwd, env, and virtualenv state with POSIX quoting", () => {
    const shell = new PersistentShell("dev", {
      cwd: "/workspace/app",
      env: { B: "two words", A: "one" },
      venv: "/opt/venv/",
    });
    const command = shell.buildCommand("pytest -q");
    expect(command).toContain("cd -- '/workspace/app'");
    expect(command).toContain("export A='one'");
    expect(command).toContain("export B='two words'");
    expect(command.indexOf("export A='one'")).toBeLessThan(command.indexOf("export B='two words'"));
    expect(command).toContain(". '/opt/venv/bin/activate'");
    expect(command).toContain('PATH="$VIRTUAL_ENV/bin:$PATH"');
    expect(command.endsWith("&& {\npytest -q\n}")).toBe(true);
    expect(command).not.toMatch(/\[\[|source |declare -a|pipefail|bash /);

    shell.setCwd("/tmp/work").setEnv("C", "3").unsetEnv("A").setVenv("/venv");
    expect(shell.cwd).toBe("/tmp/work");
    expect(shell.env).toEqual({ B: "two words", C: "3" });
    expect(shell.venv).toBe("/venv");
    expect(shell.snapshot()).toEqual({
      name: "dev",
      cwd: "/tmp/work",
      env: { B: "two words", C: "3" },
      venv: "/venv",
    });
    expect(shell.buildCommand("echo ok")).toContain("cd -- '/tmp/work'");
    expect(shell.buildCommand("echo ok")).not.toContain("export A=");
    shell.deactivateVenv();
    expect(shell.venv).toBeUndefined();
    expect(shell.buildCommand("echo ok")).not.toContain("VIRTUAL_ENV");
    expect(shell.buildCommand("echo a\r\necho b")).toContain("{\necho a\necho b\n}");
    expect(shell.reset().cwd).toBe("/workspace/app");
    expect(shell.env).toEqual({ A: "one", B: "two words" });
    expect(shell.venv).toBe("/opt/venv/");
  });

  test("escapes injected quotes and rejects invalid names, paths, and NUL bytes", () => {
    const cwd = "/tmp/a'b; rm -rf /";
    const value = "x'; touch /tmp/pwned";
    const venv = "/opt/venv'; id";
    const shell = new PersistentShell("safe", { cwd, env: { EVIL: value }, venv });
    const command = shell.buildCommand("echo 'hello'");
    expect(command).toContain(`cd -- ${shellQuote(cwd)}`);
    expect(command).toContain(`export EVIL=${shellQuote(value)}`);
    expect(command).toContain(`. ${shellQuote(`${venv}/bin/activate`)}`);
    expect(command).toContain(`'"'"'`);
    expect(command).toContain("echo 'hello'");

    expect(() => new PersistentShell("bad name")).toThrow("shell session name");
    expect(() => new PersistentShell("ok", { cwd: "" })).toThrow("Shell cwd");
    expect(() => new PersistentShell("ok", { cwd: "/tmp\0bad" })).toThrow("NUL");
    expect(() => new PersistentShell("ok", { env: { "1BAD": "x" } })).toThrow(
      "Environment variable names",
    );
    expect(() => new PersistentShell("ok", { env: { BAD: "x\0y" } })).toThrow("NUL");
    expect(() => new PersistentShell("ok", { venv: "\0" })).toThrow("Virtualenv path");
    expect(() => shell.buildCommand("  ")).toThrow("Command cannot be empty");
    expect(() => shell.buildCommand("echo \0")).toThrow("NUL");
    expect(() => shell.buildCommand("echo 1")).not.toThrow();
  });

  test("resets and disposes cleanly, and tracks named store sessions", () => {
    const store = new PersistentShellStore();
    const api = store.open("api", { cwd: "/api", env: { MODE: "dev" } });
    expect(store.open("api")).toBe(api);
    store.open("web", { cwd: "/web" });
    expect(store.list()).toEqual(["api", "web"]);
    expect(store.require("api")).toBe(api);
    expect(() => store.require("missing")).toThrow("No persistent shell session named missing");
    api.setCwd("/changed").setEnv("MODE", "prod");
    expect(store.reset("api")).toBe(true);
    expect(api.cwd).toBe("/api");
    expect(api.env).toEqual({ MODE: "dev" });
    expect(store.reset("missing")).toBe(false);
    expect(store.dispose("api")).toBe(true);
    expect(api.disposed).toBe(true);
    expect(() => api.buildCommand("echo no")).toThrow("disposed");
    expect(() => api.setCwd("/x")).toThrow("disposed");
    expect(() => api.reset()).toThrow("disposed");
    expect(() => store.open("bad name")).toThrow("shell session name");
    api.dispose();
    const web = store.require("web");
    store.disposeAll();
    expect(web.disposed).toBe(true);
    expect(store.list()).toEqual([]);
  });
});

describe("#67 pkgHelper", () => {
  test("builds unified commands with lockfile-preserving sync installs and dry-run previews", () => {
    expect(
      buildPackageCommand({ manager: "apk", action: "add", packages: ["curl"] }),
    ).toMatchObject({
      argv: ["apk", "add", "--no-cache", "curl"],
      command: "apk add --no-cache curl",
      lockfilePreserving: false,
      dryRun: false,
    });
    expect(
      buildPackageCommand({ manager: "apk", action: "remove", packages: ["curl"] }).command,
    ).toBe("apk del curl");
    expect(buildPackageCommand({ manager: "apk", action: "update" }).command).toBe("apk update");
    expect(buildPackageCommand({ manager: "apk", action: "list" }).command).toBe("apk info");

    const npmSync = buildPackageCommand({ manager: "npm", action: "install" });
    expect(npmSync.command).toBe("npm ci");
    expect(npmSync.lockfilePreserving).toBe(true);
    const npmAdd = buildPackageCommand({
      manager: "npm",
      action: "add",
      packages: ["left-pad"],
      dryRun: true,
    });
    expect(npmAdd.command).toBe("npm install --no-audit --no-fund left-pad");
    expect(npmAdd.dryRun).toBe(true);
    expect(npmAdd.preview).toBe(
      "DRY RUN (not executed): npm install --no-audit --no-fund left-pad",
    );
    expect(
      buildPackageCommand({ manager: "npm", action: "remove", packages: ["left-pad"] }).command,
    ).toBe("npm uninstall left-pad");
    expect(buildPackageCommand({ manager: "npm", action: "list" }).command).toBe(
      "npm ls --depth=0",
    );

    const pnpmSync = buildPackageCommand({ manager: "pnpm", action: "install" });
    expect(pnpmSync.command).toBe("pnpm install --frozen-lockfile");
    expect(pnpmSync.lockfilePreserving).toBe(true);
    expect(
      buildPackageCommand({ manager: "pnpm", action: "add", packages: ["vite"] }).command,
    ).toBe("pnpm add vite");
    expect(
      buildPackageCommand({ manager: "pnpm", action: "update", packages: ["vite"] }).command,
    ).toBe("pnpm update vite");

    const pipSync = buildPackageCommand({ manager: "pip", action: "install" });
    expect(pipSync.command).toBe("pip install --require-hashes --no-input -r requirements.txt");
    expect(pipSync.lockfilePreserving).toBe(true);
    expect(
      buildPackageCommand({ manager: "pip", action: "update", packages: ["requests==2.31.0"] })
        .command,
    ).toBe("pip install --no-input --upgrade requests==2.31.0");
    expect(
      buildPackageCommand({ manager: "pip", action: "remove", packages: ["requests"] }).command,
    ).toBe("pip uninstall -y requests");

    const cargoSync = buildPackageCommand({ manager: "cargo", action: "install" });
    expect(cargoSync.command).toBe("cargo fetch --locked");
    expect(cargoSync.lockfilePreserving).toBe(true);
    expect(
      buildPackageCommand({ manager: "cargo", action: "add", packages: ["serde@1.0"] }).command,
    ).toBe("cargo add serde@1.0");
    expect(
      buildPackageCommand({ manager: "cargo", action: "update", packages: ["serde"] }).command,
    ).toBe("cargo update -p serde");
    expect(buildPackageCommand({ manager: "cargo", action: "list" }).command).toBe(
      "cargo tree --depth 1",
    );

    const cwd = "/workspace/a'b";
    const plan = buildPackageCommand({
      manager: "npm",
      action: "add",
      packages: ["@scope/pkg@1.2.3"],
      cwd,
    });
    expect(plan.command).toBe(
      `cd -- ${shellQuote(cwd)} && npm install --no-audit --no-fund @scope/pkg@1.2.3`,
    );
    expect(plan.packages).toEqual(["@scope/pkg@1.2.3"]);
  });

  test("validates package names strictly for every manager", () => {
    expect(validatePackageName("apk", "curl=8.5.0-r0")).toBe(true);
    expect(validatePackageName("npm", "@scope/pkg-name@1.2.3")).toBe(true);
    expect(validatePackageName("pnpm", "left-pad")).toBe(true);
    expect(validatePackageName("pip", "requests==2.31.0")).toBe(true);
    expect(validatePackageName("cargo", "serde@1.0.200")).toBe(true);

    const badNames = [
      "",
      "foo; rm -rf /",
      "foo bar",
      "--force",
      "$(id)",
      "`id`",
      "foo'bar",
      'foo"bar',
      "foo\nbar",
      "../etc/passwd",
      "http://evil.test/pkg",
      "foo|bar",
      "foo&bar",
      "foo>bar",
      "x".repeat(215),
    ];
    for (const manager of ["apk", "npm", "pnpm", "pip", "cargo"] as const) {
      for (const name of badNames) {
        expect(validatePackageName(manager, name)).toBe(false);
        expect(() => buildPackageCommand({ manager, action: "add", packages: [name] })).toThrow(
          "Invalid",
        );
      }
    }
    expect(validatePackageName("npm", "foo/bar")).toBe(false);
    expect(validatePackageName("cargo", "1crate")).toBe(false);
    expect(validatePackageName("apk", "Curl")).toBe(false);

    expect(() => buildPackageCommand({ manager: "npm", action: "add" })).toThrow("at least one");
    expect(() => buildPackageCommand({ manager: "pnpm", action: "add" })).toThrow("at least one");
    expect(() => buildPackageCommand({ manager: "pip", action: "add" })).toThrow("at least one");
    expect(() => buildPackageCommand({ manager: "cargo", action: "add" })).toThrow("at least one");
    expect(() => buildPackageCommand({ manager: "pnpm", action: "remove" })).toThrow(
      "at least one",
    );
    expect(() => buildPackageCommand({ manager: "pip", action: "update" })).toThrow("at least one");
    expect(() => buildPackageCommand({ manager: "apk", action: "install" })).toThrow(
      "at least one",
    );
    expect(() =>
      buildPackageCommand({ manager: "npm", action: "install", cwd: "/tmp\0bad" }),
    ).toThrow("NUL");
    expect(() => buildPackageCommand({ manager: "yarn" as never, action: "list" })).toThrow(
      "Unsupported package manager",
    );
    expect(() => buildPackageCommand({ manager: "npm", action: "bogus" as never })).toThrow(
      "Unsupported package action",
    );
  });
});

describe("#68 previewServer", () => {
  test("validates ports and hosts, and builds preview URLs", () => {
    expect(validatePreviewPort(1024)).toBe(1024);
    expect(validatePreviewPort(65535)).toBe(65535);
    for (const port of [1023, 0, -1, 65536, 1024.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => validatePreviewPort(port)).toThrow("1024 to 65535");
    }
    expect(validatePreviewHost("127.0.0.1")).toBe("127.0.0.1");
    expect(validatePreviewHost("localhost")).toBe("localhost");
    expect(validatePreviewHost("my-device.local")).toBe("my-device.local");
    expect(validatePreviewHost("2001:db8::1")).toBe("2001:db8::1");
    for (const host of [
      "",
      "127.0.0.1; rm -rf /",
      "evil.com@127.0.0.1",
      "http://localhost",
      "-oProxyCommand=x",
      "999.1.1.1",
      "bad host",
      "host:port",
    ]) {
      expect(() => validatePreviewHost(host)).toThrow("valid IPv4, IPv6 or hostname");
    }
    expect(buildPreviewUrl("127.0.0.1", 5173)).toBe("http://127.0.0.1:5173/");
    expect(buildPreviewUrl("0.0.0.0", 8080)).toBe("http://127.0.0.1:8080/");
    expect(buildPreviewUrl("::1", 8080)).toBe("http://[::1]:8080/");
    expect(buildPreviewUrl("::", 8080)).toBe("http://[::1]:8080/");
    expect(buildPreviewUrl("localhost", 3000, "/index.html")).toBe(
      "http://localhost:3000/index.html",
    );
    expect(() => buildPreviewUrl("localhost", 8080, "no-slash")).toThrow("Preview path");
    expect(() => buildPreviewUrl("localhost", 8080, "/../secret")).toThrow("Preview path");
  });

  test("builds commands for vite, http-server, flask and next", () => {
    expect(buildPreviewCommand({ kind: "vite", port: 5173 })).toBe(
      "npx vite --host 127.0.0.1 --port 5173 --strictPort",
    );
    expect(
      buildPreviewCommand({
        kind: "http-server",
        port: 8080,
        root: "/tmp/site dir",
        cwd: "/workspace/a'b",
      }),
    ).toBe(
      `cd -- ${shellQuote("/workspace/a'b")} && npx http-server ${shellQuote("/tmp/site dir")} -a 127.0.0.1 -p 8080 -c-1`,
    );
    expect(
      buildPreviewCommand({ kind: "flask", port: 5000, entry: "app:create_app", host: "0.0.0.0" }),
    ).toBe("python3 -m flask --app app:create_app run --host 0.0.0.0 --port 5000");
    expect(buildPreviewCommand({ kind: "next", port: 3000 })).toBe(
      "npx next dev -H 127.0.0.1 -p 3000",
    );
    expect(() =>
      buildPreviewCommand({ kind: "flask", port: 5000, entry: "app; rm -rf /" }),
    ).toThrow("Flask application entry");
    expect(() => buildPreviewCommand({ kind: "php" as never, port: 3000 })).toThrow(
      "Unsupported preview server",
    );
  });

  test("checks port conflicts with POSIX/Toybox-safe commands", () => {
    const command = buildPortConflictCheckCommand(5173);
    expect(command).toContain("port=5173");
    expect(command).toContain("command -v ss");
    expect(command).toContain("ss -ltn");
    expect(command).toContain("command -v netstat");
    expect(command).toContain("netstat -ltn");
    expect(command).toContain("lsof -nP -iTCP");
    expect(command).toContain("grep -Eq");
    expect(command).toContain("'in-use'");
    expect(command).toContain("'free'");
    expect(command).toContain("exit 2");
    expect(command).not.toMatch(/\bbash\b|\bsource\b|\[\[\s|\/dev\/tcp/);
    expect(() => buildPortConflictCheckCommand(80)).toThrow("1024 to 65535");
  });

  test("builds start/stop/status PID helpers with quoted paths and safe cleanup", () => {
    const pidFile = "/tmp/preview'dir/vite.pid";
    const logFile = "/tmp/preview'dir/vite.log";
    const plan = buildPreviewPlan({
      kind: "vite",
      port: 5173,
      cwd: "/work's app",
      pidFile,
      logFile,
    });
    expect(plan.pidFile).toBe(pidFile);
    expect(plan.logFile).toBe(logFile);
    expect(plan.previewUrl).toBe("http://127.0.0.1:5173/");
    expect(plan.startCommand).toBe(
      buildPreviewStartCommand({ kind: "vite", port: 5173, cwd: "/work's app", pidFile, logFile }),
    );
    expect(plan.startCommand).toContain(`mkdir -p ${shellQuote("/tmp/preview'dir")}`);
    expect(plan.startCommand).toContain(`cd -- ${shellQuote("/work's app")}`);
    expect(plan.startCommand).toContain(
      `nohup sh -c ${shellQuote("exec npx vite --host 127.0.0.1 --port 5173 --strictPort")}`,
    );
    expect(plan.startCommand).toContain(`> ${shellQuote(logFile)} 2>&1 < /dev/null &`);
    expect(plan.startCommand).toContain("pid=$!");
    expect(plan.startCommand).toContain(`> ${shellQuote(pidFile)}`);
    expect(plan.startCommand).not.toMatch(/\[\[|source |declare |bash/);

    const stop = buildPreviewStopCommand(pidFile);
    expect(stop).toBe(plan.stopCommand);
    expect(stop).toContain(`pid_file=${shellQuote(pidFile)}`);
    expect(stop).toContain('case "$pid" in');
    expect(stop).toContain("*[!0-9]*");
    expect(stop).toContain(`kill -0 "$pid"`);
    expect(stop).toContain(`kill "$pid"`);
    expect(stop).toContain(`kill -9 "$pid"`);
    expect(stop).toContain(`rm -f "$pid_file"`);
    expect(stop).toContain("stale PID file");
    expect(stop).not.toMatch(/\[\[|source |declare |bash|\/proc\//);

    const status = buildPreviewStatusCommand(pidFile);
    expect(status).toContain("'running pid=%s\\n'");
    expect(status).toContain("'stale pid=%s\\n'");
    expect(status).toContain("'stopped'");
    expect(status).not.toMatch(/\[\[|source |declare |bash/);
  });

  test("parses PID files strictly and rejects unsafe preview inputs", () => {
    expect(parsePreviewPid(" 1234\n")).toBe(1234);
    expect(parsePreviewPid("2")).toBe(2);
    for (const value of ["", "0", "1", "-5", "12 34", "abc", "12;id", "99999999999999999999"]) {
      expect(parsePreviewPid(value)).toBeUndefined();
    }
    expect(() => buildPreviewPlan({ kind: "vite", port: 5173, pidFile: "" })).toThrow(
      "Preview PID file",
    );
    expect(() => buildPreviewPlan({ kind: "vite", port: 5173, logFile: "/tmp/bad\0.log" })).toThrow(
      "NUL",
    );
    expect(() => buildPreviewPlan({ kind: "vite", port: 5173, cwd: "" })).toThrow(
      "Preview working dir",
    );
    expect(() => buildPreviewStopCommand("")).toThrow("Preview PID file");
  });
});

describe("#69 ghActions", () => {
  test("validates owner/repo slugs and enforces HTTPS api.github.com URLs", () => {
    expect(parseRepoSlug("Octo-Org/my.repo_1")).toEqual({
      owner: "Octo-Org",
      repo: "my.repo_1",
    });
    for (const slug of [
      "",
      "owner",
      "owner/",
      "/repo",
      "owner/repo/extra",
      "owner//repo",
      "owner/..",
      "../repo",
      "owner/re po",
      "https://github.com/owner/repo",
      "owner/repo?x=1",
      "owner/repo#frag",
      "-owner/repo",
      "owner/repo\n",
    ]) {
      expect(() => parseRepoSlug(slug)).toThrow("Use owner/repo");
    }
    const safe = buildRunsUrl("octo/repo");
    expect(safe).toMatch(/^https:\/\/api\.github\.com\//);
    expect(assertGitHubApiUrl(safe)).toBe(safe);
    for (const url of [
      "http://api.github.com/repos/octo/repo",
      "https://evil.test/repos/octo/repo",
      "https://api.github.com.evil.test/repos/octo/repo",
      "https://user:pass@api.github.com/repos/octo/repo",
      "https://api.github.com:444/repos/octo/repo",
    ]) {
      expect(() => assertGitHubApiUrl(url)).toThrow("HTTPS api.github.com");
    }
    expect(() => assertGitHubApiUrl("not a url")).toThrow("Invalid GitHub API URL");
  });

  test("builds runs, jobs, and log excerpt URLs with validated filters", () => {
    const runs = new URL(
      buildRunsUrl("octo/repo", {
        perPage: 5,
        branch: "feature/x",
        event: "push",
        status: "completed",
      }),
    );
    expect(runs.origin).toBe("https://api.github.com");
    expect(runs.pathname).toBe("/repos/octo/repo/actions/runs");
    expect(runs.searchParams.get("per_page")).toBe("5");
    expect(runs.searchParams.get("branch")).toBe("feature/x");
    expect(runs.searchParams.get("event")).toBe("push");
    expect(runs.searchParams.get("status")).toBe("completed");
    expect(buildRunsUrl("octo/repo", { workflow: "ci.yml", perPage: 1 })).toBe(
      "https://api.github.com/repos/octo/repo/actions/workflows/ci.yml/runs?per_page=1",
    );
    expect(() => buildRunsUrl("octo/repo", { perPage: 0 })).toThrow("1 to 100");
    expect(() => buildRunsUrl("octo/repo", { perPage: 101 })).toThrow("1 to 100");
    expect(() => buildRunsUrl("octo/repo", { perPage: 1.5 })).toThrow("1 to 100");
    expect(() => buildRunsUrl("octo/repo", { status: "bad status" })).toThrow(
      "Invalid GitHub status",
    );
    expect(() => buildRunsUrl("octo/repo", { event: "push;id" })).toThrow("Invalid GitHub event");
    expect(() => buildRunsUrl("octo/repo", { workflow: "a/b" })).toThrow("Invalid GitHub workflow");
    expect(() => buildRunsUrl("octo/repo", { branch: "a\nb" })).toThrow("Invalid GitHub branch");

    expect(buildJobsUrl("octo/repo", 42)).toBe(
      "https://api.github.com/repos/octo/repo/actions/runs/42/jobs?per_page=100",
    );
    expect(buildJobsUrl("octo/repo", "42", 5)).toContain("per_page=5");
    for (const badId of [0, -1, 1.5, "1;drop", "", "01"]) {
      expect(() => buildJobsUrl("octo/repo", badId)).toThrow("Invalid GitHub run id");
    }
    expect(buildRunLogsApiUrl("octo/repo", 99)).toBe(
      "https://api.github.com/repos/octo/repo/actions/runs/99/logs",
    );
    expect(buildJobLogsApiUrl("octo/repo", 7)).toBe(
      "https://api.github.com/repos/octo/repo/actions/jobs/7/logs",
    );
    expect(buildLogExcerptUrl("octo/repo", { runId: 99 })).toBe(
      "https://github.com/octo/repo/actions/runs/99",
    );
    expect(buildLogExcerptUrl("octo/repo", { runId: 99, jobId: 7 })).toBe(
      "https://github.com/octo/repo/actions/runs/99/job/7",
    );
    expect(buildLogExcerptUrl("octo/repo", { runId: 99, jobId: 7, stepNumber: 3 })).toBe(
      "https://github.com/octo/repo/actions/runs/99/job/7#step:3:1",
    );
    expect(() => buildLogExcerptUrl("octo/repo", { runId: 99, jobId: 7, stepNumber: 0 })).toThrow(
      "Invalid GitHub step number",
    );
  });

  test("parses payloads and extracts failed job steps with log excerpt URLs", () => {
    const runs = parseWorkflowRuns({
      workflow_runs: [
        {
          id: 10,
          name: "CI",
          display_title: "Fix tests",
          status: "completed",
          conclusion: "failure",
          head_branch: "main",
          event: "push",
          run_number: 4,
          run_attempt: 2,
          html_url: "https://github.com/octo/repo/actions/runs/10",
          created_at: "2025-01-01T00:00:00Z",
          updated_at: "2025-01-01T00:01:00Z",
        },
        { id: 11, status: "in_progress", conclusion: null, html_url: "javascript:alert(1)" },
      ],
    });
    expect(runs[0]).toMatchObject({
      id: 10,
      name: "CI",
      displayTitle: "Fix tests",
      conclusion: "failure",
      headBranch: "main",
      runNumber: 4,
      runAttempt: 2,
    });
    expect(runs[1]?.htmlUrl).toBeUndefined();
    expect(() => parseWorkflowRuns({ nope: [] })).toThrow("unexpected runs payload");
    expect(() => parseWorkflowRuns({ workflow_runs: [{ id: 0 }] })).toThrow("invalid workflow run");

    const jobs = parseWorkflowJobs({
      jobs: [
        {
          id: 7,
          name: "test",
          status: "completed",
          conclusion: "failure",
          html_url: "https://github.com/octo/repo/actions/runs/10/job/7",
          steps: [
            { number: 1, name: "checkout", status: "completed", conclusion: "success" },
            { number: 2, name: "run tests", status: "completed", conclusion: "failure" },
            { number: 3, name: "upload", status: "skipped", conclusion: "skipped" },
          ],
        },
        { id: 8, name: "build", status: "completed", conclusion: "success", steps: [] },
        { id: 9, name: "cancelled", status: "completed", conclusion: "cancelled", steps: [] },
      ],
    });
    const failed = extractFailedJobs("octo/repo", 10, jobs);
    expect(failed).toHaveLength(2);
    expect(failed[0]).toMatchObject({
      id: 7,
      name: "test",
      conclusion: "failure",
      runUrl: "https://github.com/octo/repo/actions/runs/10",
      logsUrl: "https://api.github.com/repos/octo/repo/actions/jobs/7/logs",
    });
    expect(failed[0]?.failedSteps).toEqual([
      {
        jobId: 7,
        jobName: "test",
        stepNumber: 2,
        stepName: "run tests",
        conclusion: "failure",
        logExcerptUrl: "https://github.com/octo/repo/actions/runs/10/job/7#step:2:1",
        logsUrl: "https://api.github.com/repos/octo/repo/actions/jobs/7/logs",
      },
    ]);
    expect(failed[1]).toMatchObject({ id: 9, failedSteps: [] });
    expect(() => parseWorkflowJobs({ jobs: "nope" })).toThrow("unexpected jobs payload");
  });

  test("sends optional tokens without logging, echoing, or leaking them", async () => {
    const token = "ghp_secret_token_1234567890";
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchStub: GitHubActionsFetch = async (url, init) => {
      calls.push({ url, headers: init.headers });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            workflow_runs: [{ id: 1, name: "CI", status: "completed", conclusion: "success" }],
          }),
      };
    };
    const consoleLog = vi.spyOn(console, "log");
    const consoleError = vi.spyOn(console, "error");
    const consoleWarn = vi.spyOn(console, "warn");
    const client = new GitHubActionsClient({ token, fetch: fetchStub });
    expect(client.hasToken).toBe(true);
    expect(JSON.stringify(client)).not.toContain(token);
    expect(String(client)).not.toContain(token);
    const runs = await client.latestRuns("octo/repo", { perPage: 3 });
    expect(runs).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toMatch(/^https:\/\/api\.github\.com\/repos\/octo\/repo\/actions\/runs/);
    expect(calls[0]?.url).not.toContain(token);
    expect(calls[0]?.headers.Authorization).toBe(`Bearer ${token}`);
    expect(calls[0]?.headers.Accept).toBe("application/vnd.github+json");
    expect(calls[0]?.headers["X-GitHub-Api-Version"]).toBe("2022-11-28");

    const anonymousCalls: Record<string, string>[] = [];
    const anonymous = new GitHubActionsClient({
      fetch: async (_url, init) => {
        anonymousCalls.push(init.headers);
        return { ok: true, status: 200, text: async () => JSON.stringify({ workflow_runs: [] }) };
      },
    });
    expect(anonymous.hasToken).toBe(false);
    await anonymous.latestRuns("octo/repo");
    expect(anonymousCalls[0]?.Authorization).toBeUndefined();
    expect(new GitHubActionsClient({ token: "", fetch: fetchStub }).hasToken).toBe(false);

    const badTokens = ["bad token", "line\nbreak", "x".repeat(513)];
    for (const bad of badTokens) {
      let error: unknown;
      try {
        new GitHubActionsClient({ token: bad });
      } catch (cause) {
        error = cause;
      }
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("GitHub token is invalid.");
      expect((error as Error).message).not.toContain(bad.slice(0, 4));
    }

    const failingFetch: GitHubActionsFetch = async () => ({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      text: async () => JSON.stringify({ message: `Bad credentials for ${token}` }),
    });
    const failing = new GitHubActionsClient({ token, fetch: failingFetch });
    let httpError = "";
    try {
      await failing.latestRuns("octo/repo");
    } catch (cause) {
      httpError = cause instanceof Error ? cause.message : String(cause);
    }
    expect(httpError).toContain("HTTP 401");
    expect(httpError).toContain("[REDACTED]");
    expect(httpError).not.toContain(token);

    const network = new GitHubActionsClient({
      token,
      fetch: async () => {
        throw new Error(`network failed for ${token}`);
      },
    });
    let networkError = "";
    try {
      await network.latestRuns("octo/repo");
    } catch (cause) {
      networkError = cause instanceof Error ? cause.message : String(cause);
    }
    expect(networkError).toContain("[REDACTED]");
    expect(networkError).not.toContain(token);

    const invalidJson = new GitHubActionsClient({
      token,
      fetch: async () => ({ ok: true, status: 200, text: async () => "<html>" }),
    });
    await expect(invalidJson.latestRuns("octo/repo")).rejects.toThrow("invalid JSON");

    const loggedFetch: GitHubActionsFetch = async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          jobs: [
            {
              id: 7,
              name: "test",
              status: "completed",
              conclusion: "failure",
              steps: [{ number: 2, name: "tests", status: "completed", conclusion: "failure" }],
            },
          ],
        }),
    });
    const failingJobs = new GitHubActionsClient({ token, fetch: loggedFetch });
    const failedSteps = await failingJobs.failedSteps("octo/repo", 10);
    expect(failedSteps).toHaveLength(1);
    expect(failingJobs.jobLogsUrl("octo/repo", 7)).toBe(
      "https://api.github.com/repos/octo/repo/actions/jobs/7/logs",
    );
    expect(consoleLog).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });
});

describe("#70 releaseAssistant", () => {
  test("validates SemVer strictly and bumps patch/minor/major", () => {
    expect(parseSemver("1.2.3")).toEqual({ major: 1, minor: 2, patch: 3 });
    expect(parseSemver("2.0.0-rc.1+build.5")).toEqual({
      major: 2,
      minor: 0,
      patch: 0,
      prerelease: "rc.1",
      build: "build.5",
    });
    for (const bad of [
      "",
      "1.2",
      "1.2.3.4",
      "01.2.3",
      "1.02.3",
      "1.2.03",
      "v1.2.3",
      "1.2.3-",
      "1.2.3-01",
      "1.2.3+",
      "1.2.x",
      "1.2.3 ",
      "99999999999999999999.0.0",
    ]) {
      expect(() => parseSemver(bad)).toThrow();
    }
    expect(bumpSemver("1.2.3", "patch")).toBe("1.2.4");
    expect(bumpSemver("1.2.3", "minor")).toBe("1.3.0");
    expect(bumpSemver("1.2.3", "major")).toBe("2.0.0");
    expect(bumpSemver("0.9.9", "minor")).toBe("0.10.0");
    expect(bumpSemver("1.2.3-beta.1", "patch")).toBe("1.2.4");
    expect(() => bumpSemver("1.2.3", "bogus" as never)).toThrow("Unknown SemVer bump");
    expect(() => bumpSemver("bad", "patch")).toThrow("valid SemVer");
  });

  test("drafts changelog entries and preflight checklists", () => {
    expect(
      draftChangelogEntry({
        version: "1.2.4",
        date: "2025-01-31",
        added: ["Device compatibility matrix"],
        changed: ["Updated shell helpers", "Second line\ncontinuation"],
        fixed: ["CRLF detection"],
        removed: ["Old stub"],
        security: ["Strict token redaction"],
        notes: "See docs/DEVICE_COMPATIBILITY.md.\n\nThanks to testers.",
      }),
    ).toBe(
      [
        "## [1.2.4] - 2025-01-31",
        "",
        "### Added",
        "- Device compatibility matrix",
        "",
        "### Changed",
        "- Updated shell helpers",
        "- Second line continuation",
        "",
        "### Fixed",
        "- CRLF detection",
        "",
        "### Removed",
        "- Old stub",
        "",
        "### Security",
        "- Strict token redaction",
        "",
        "See docs/DEVICE_COMPATIBILITY.md.",
        "",
        "Thanks to testers.",
        "",
      ].join("\n"),
    );
    expect(() =>
      draftChangelogEntry({ version: "1.2.3", date: "2025-02-30", added: ["x"] }),
    ).toThrow("real calendar date");
    expect(() => draftChangelogEntry({ version: "bad", date: "2025-01-01", added: ["x"] })).toThrow(
      "valid SemVer",
    );
    expect(() => draftChangelogEntry({ version: "1.2.3", date: "2025-01-01" })).toThrow(
      "at least one",
    );
    expect(draftChangelogEntry({ version: "1.2.3", added: ["x"] })).toMatch(
      /^## \[1\.2\.3\] - \d{4}-\d{2}-\d{2}\n\n### Added\n- x\n$/,
    );
    expect(() =>
      draftChangelogEntry({ version: "1.2.3", date: "2025-01-01", added: ["  "] }),
    ).toThrow("at least one");

    expect(PREFLIGHT_CHECKLIST.map(({ id }) => id)).toEqual([
      "lf",
      "oxfmt",
      "oxlint",
      "vitest",
      "build",
    ]);
    expect(LF_CHECK_COMMAND).toContain("git grep -Il \"$(printf '\\r')\"");
    expect(LF_CHECK_COMMAND).not.toContain("$'");
    expect(PREFLIGHT_CHECKLIST.find(({ id }) => id === "oxfmt")?.command).toBe("npx oxfmt --check");
    expect(PREFLIGHT_CHECKLIST.find(({ id }) => id === "oxlint")?.command).toBe("npx oxlint");
    expect(PREFLIGHT_CHECKLIST.find(({ id }) => id === "vitest")?.command).toBe("npx vitest run");
    expect(PREFLIGHT_CHECKLIST.find(({ id }) => id === "build")?.command).toBe("npm run build");
    const copy = createPreflightChecklist();
    copy[0] = { ...copy[0]!, command: "mutated" };
    expect(PREFLIGHT_CHECKLIST[0]?.command).toBe(LF_CHECK_COMMAND);
    expect(formatPreflightChecklist()).toContain("- [ ] **lf**");
    expect(formatPreflightChecklist()).toContain("npx oxlint");
  });

  test("renders a dry-run tag/push preview and never executes commands", () => {
    const preview = buildReleaseTagPreview({ version: "1.2.3" });
    expect(preview).toMatchObject({
      dryRun: true,
      version: "1.2.3",
      tag: "v1.2.3",
      remote: "origin",
      tagCommand: "git tag -a v1.2.3 -m 'Release v1.2.3'",
      pushCommand: "git push origin v1.2.3",
    });
    expect(preview.commands).toEqual([preview.tagCommand, preview.pushCommand]);
    expect(preview.preview).toContain("Dry run only");
    expect(preview.preview).toContain(preview.tagCommand);
    expect(preview.preview).toContain(preview.pushCommand);

    const custom = buildReleaseTagPreview({
      version: "2.0.0-rc.1",
      tagPrefix: "rel-",
      remote: "upstream",
      tagMessage: "Ship it's fine; rm -rf /",
    });
    expect(custom.tag).toBe("rel-2.0.0-rc.1");
    expect(custom.tagCommand).toContain(shellQuote("Ship it's fine; rm -rf /"));
    expect(custom.tagCommand).toContain("'\"'\"'");
    expect(custom.pushCommand).toBe("git push upstream rel-2.0.0-rc.1");

    for (const invalid of [
      { version: "1.2.3", remote: "origin;rm" },
      { version: "1.2.3", remote: "-origin" },
      { version: "1.2.3", remote: "https://github.com/x/y" },
      { version: "1.2.3", tagPrefix: "v;rm" },
      { version: "1.2.3", tagPrefix: ".." },
      { version: "1.2.3", tagPrefix: "-v" },
      { version: "1.2.3", tagMessage: " " },
      { version: "1.2", tagPrefix: "v" },
    ]) {
      expect(() => buildReleaseTagPreview(invalid)).toThrow();
    }
    const source = readFileSync("src/tools/releaseAssistant.ts", "utf8");
    expect(source).not.toMatch(/child_process|execSync|execFile|spawn\(|fetch\(/);
    expect(source).not.toContain("push --force");
  });
});

describe("#71 sshProfiles", () => {
  test("validates profiles strictly and rejects password fields", () => {
    expect(
      normalizeSshProfile({
        name: "prod-web",
        host: "example.com",
        user: "deploy",
        port: 2222,
        identityFile: "~/.ssh/id_ed25519",
      }),
    ).toEqual({
      name: "prod-web",
      host: "example.com",
      user: "deploy",
      port: 2222,
      identityFile: "~/.ssh/id_ed25519",
    });
    expect(
      normalizeSshProfile({
        name: "ipv6",
        host: "2001:db8::1",
        user: "root",
        identityFile: "/home/me/My Keys/id_ed25519",
      }),
    ).toMatchObject({ host: "2001:db8::1", port: 22, identityFile: "/home/me/My Keys/id_ed25519" });

    for (const name of ["", "bad name", "../x", "-name", "x".repeat(65)]) {
      expect(() => validateSshProfileName(name)).toThrow("SSH profile name");
    }
    for (const host of [
      "",
      "host; rm -rf /",
      "user@host",
      "-oProxyCommand=x",
      "https://host",
      "host/path",
      "bad host",
      "999.1.1.1",
      "host:22",
    ]) {
      expect(() => validateSshHost(host)).toThrow("SSH host");
    }
    for (const user of ["", "root;id", "user name", "-user", "user@host", "user:host"]) {
      expect(() => validateSshUser(user)).toThrow("SSH user name");
    }
    for (const port of [0, -1, 65536, 22.5, Number.NaN]) {
      expect(() => validateSshPort(port)).toThrow("SSH port");
    }
    expect(validateSshPort(undefined)).toBe(22);
    for (const identityFile of [
      "",
      "relative/key",
      "/home/../etc/passwd",
      "/tmp/key; rm -rf /",
      "/tmp/key$(id)",
      "/tmp/key\nnext",
      "/tmp/key\0",
    ]) {
      expect(() =>
        normalizeSshProfile({ name: "host", host: "example.com", user: "deploy", identityFile }),
      ).toThrow("identity file");
    }
    const secretInput = {
      name: "host",
      host: "example.com",
      user: "deploy",
      password: "hunter2",
    };
    for (const field of ["password", "passphrase", "secret", "token", "privateKey", "api_key"]) {
      expect(() =>
        normalizeSshProfile({
          name: "host",
          host: "example.com",
          user: "deploy",
          [field]: "secret",
        } as never),
      ).toThrow("key-only");
    }
    expect(() => normalizeSshProfile(secretInput as never)).toThrow("key-only");
    const clean = normalizeSshProfile({
      name: "host",
      host: "example.com",
      user: "deploy",
      extra: "ignored",
    } as never);
    expect("extra" in clean).toBe(false);
    expect("password" in clean).toBe(false);
  });

  test("builds key-only BatchMode=yes SSH commands with safely quoted paths and commands", () => {
    const command = buildSshCommand(
      {
        name: "prod",
        host: "example.com",
        user: "deploy",
        port: 2222,
        identityFile: "~/.ssh/id_ed25519",
      },
      "cd /srv/app && git status",
    );
    expect(command).toContain("ssh -o BatchMode=yes");
    expect(command).toContain("-o PasswordAuthentication=no");
    expect(command).toContain("-o KbdInteractiveAuthentication=no");
    expect(command).toContain("-o PreferredAuthentications=publickey");
    expect(command).toContain("-o PubkeyAuthentication=yes");
    expect(command).toContain("-o ConnectTimeout=10");
    expect(command).toContain("-p 2222");
    expect(command).toContain(`-i ${shellQuote("~/.ssh/id_ed25519")}`);
    expect(command).toContain("-o IdentitiesOnly=yes");
    expect(command).toContain(shellQuote("deploy@example.com"));
    expect(command.endsWith(shellQuote("cd /srv/app && git status"))).toBe(true);
    expect(command).not.toContain("StrictHostKeyChecking=no");

    const noIdentity = buildSshCommand({
      name: "prod",
      host: "example.com",
      user: "deploy",
    });
    expect(noIdentity).not.toContain("-i ");
    expect(noIdentity).not.toContain("IdentitiesOnly=yes");
    expect(noIdentity.endsWith(shellQuote("deploy@example.com"))).toBe(true);

    const injected = buildSshCommand(
      { name: "prod", host: "example.com", user: "deploy" },
      "echo ok; rm -rf / && id",
    );
    expect(injected.endsWith(shellQuote("echo ok; rm -rf / && id"))).toBe(true);
    expect(() =>
      buildSshCommand({ name: "prod", host: "example.com", user: "deploy" }, "  "),
    ).toThrow("Remote command cannot be empty");
    expect(() =>
      buildSshCommand({ name: "prod", host: "example.com", user: "deploy" }, "echo \0"),
    ).toThrow("NUL");
  });

  test("stores profiles without secrets, builds commands, and redacts display output", () => {
    const store = new SshProfileStore([
      {
        name: "web",
        host: "web.example.com",
        user: "deploy",
        port: 2200,
        identityFile: "/home/deploy/.ssh/id_ed25519",
      },
    ]);
    expect(store.list().map(({ name }) => name)).toEqual(["web"]);
    expect(store.get("web")?.port).toBe(2200);
    expect(() => store.add({ name: "web", host: "other.example.com", user: "deploy" })).toThrow(
      "already exists",
    );
    store.add({ name: "api", host: "api.example.com", user: "ubuntu" });
    expect(store.list().map(({ name }) => name)).toEqual(["api", "web"]);
    store.upsert({ name: "api", host: "api2.example.com", user: "ubuntu", port: 2022 });
    expect(store.get("api")).toMatchObject({ host: "api2.example.com", port: 2022 });
    expect(store.buildCommand("api", "uname -a")).toContain(shellQuote("ubuntu@api2.example.com"));
    expect(() => store.buildCommand("missing")).toThrow("Unknown SSH profile");
    expect(store.remove("api")).toBe(true);
    expect(store.remove("api")).toBe(false);

    const redacted = store.redacted();
    expect(redacted).toEqual([
      {
        name: "web",
        host: "web.example.com",
        user: "deploy",
        port: 2200,
        auth: "publickey",
        identityFile: "[redacted]",
      },
    ]);
    expect(JSON.stringify(redacted)).not.toContain("/home/deploy/.ssh");
    expect(JSON.stringify(redacted)).not.toContain("password");

    const mixed = redactSshProfiles([
      {
        name: "raw",
        host: "example.com",
        user: "deploy",
        port: 99999,
        identityFile: "/secret/key",
        password: "hunter2",
        passphrase: "phrase",
        token: "ghp_token",
      },
      { name: "defaults", host: "h", user: "u" },
      null,
      "skip",
      {},
    ]);
    expect(mixed).toEqual([
      {
        name: "raw",
        host: "example.com",
        user: "deploy",
        port: 22,
        auth: "publickey",
        identityFile: "[redacted]",
      },
      { name: "defaults", host: "h", user: "u", port: 22, auth: "publickey" },
    ]);
    const serialized = JSON.stringify(mixed);
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("phrase");
    expect(serialized).not.toContain("ghp_token");
    expect(serialized).not.toContain("/secret/key");
    store.clear();
    expect(store.list()).toEqual([]);
  });
});

describe("#72 envDoctor", () => {
  test("builds a POSIX/Toybox-safe five-check command bundle with quoted project paths", () => {
    const commands = buildEnvDoctorCommands({
      projectDir: "/tmp/x'; rm -rf /",
      staleCacheDays: 7,
    });
    expect(commands.map(({ id }) => id)).toEqual([...ENV_DOCTOR_CHECKS]);
    expect(commands).toHaveLength(5);
    const script = buildEnvDoctorScript({ projectDir: "/tmp/x'; rm -rf /", staleCacheDays: 7 });
    expect(script.startsWith("#!/bin/sh\n")).toBe(true);
    expect(script).toContain("env_doctor=1");
    expect(script).toContain("# --- path ---");
    expect(script).toContain("# --- ca-certificates ---");
    expect(script).toContain("# --- crlf-scripts ---");
    expect(script).toContain("# --- npm-cache ---");
    expect(script).toContain("# --- disk-space ---");
    expect(script).toContain(shellQuote("/tmp/x'; rm -rf /"));
    expect(script).toContain("'\"'\"'");
    expect(script).toContain("-mtime +7");
    expect(script).toContain("df -P -k");
    expect(script).toContain("grep -c 'BEGIN CERTIFICATE'");
    expect(script).toContain("grep -q \"$(printf '\\r')\"");
    expect(script).not.toMatch(/\[\[|source |declare |local |pipefail|echo -e|\/dev\/tcp|\$'\\r'/);
    for (const command of commands) expect(command.command.trim().length).toBeGreaterThan(0);

    expect(() => buildEnvDoctorCommands({ staleCacheDays: 0 })).toThrow("Stale cache days");
    expect(() => buildEnvDoctorCommands({ diskWarnPercent: 0 })).toThrow("Disk warning percent");
    expect(() => buildEnvDoctorCommands({ diskWarnPercent: 101 })).toThrow("Disk warning percent");
    expect(() => buildEnvDoctorCommands({ projectDir: "" })).toThrow("Project directory");
    expect(() => buildEnvDoctorCommands({ projectDir: "/tmp/a\nb" })).toThrow("single-line");
    expect(() => buildEnvDoctorCommands({ projectDir: "/tmp/a\0b" })).toThrow("NUL");
  });

  test("parses a healthy Alpine PRoot report and catches PATH/CA/cache/disk warnings", () => {
    const healthy = parseEnvDoctorOutput(
      [
        "env_doctor=1",
        "path=/usr/local/bin:/usr/bin:/bin",
        "ca_certificates=present",
        "ca_cert_count=140",
        "ca_tool=present",
        "npm_cache=present",
        "npm_cache_kb=1024",
        "npm_cache_stale_files=0",
        "disk_total_kb=1000000",
        "disk_avail_kb=600000",
        "disk_use_pct=50%",
      ].join("\r\n"),
    );
    expect(healthy).toEqual({
      healthy: true,
      issues: [],
      path: {
        value: "/usr/local/bin:/usr/bin:/bin",
        entries: ["/usr/local/bin", "/usr/bin", "/bin"],
        missing: [],
        duplicates: [],
      },
      caCertificates: { present: true, count: 140, toolPresent: true },
      crlfScripts: [],
      npmCache: { present: true, sizeKb: 1024, staleFiles: 0, stale: false },
      disk: { totalKb: 1000000, availableKb: 600000, usePercent: 50, lowSpace: false },
    });

    const pathMissing = parseEnvDoctorOutput(
      "path=/usr/bin:/bin\nca_certificates=present\nca_cert_count=1\n",
    );
    expect(pathMissing.healthy).toBe(false);
    expect(pathMissing.path.missing).toEqual(["/usr/local/bin"]);
    expect(pathMissing.issues).toContainEqual(
      expect.objectContaining({
        check: "path",
        severity: "warning",
        fix: expect.stringContaining("export PATH="),
      }),
    );
    const pathDuplicates = parseEnvDoctorOutput(
      "path=/usr/bin:/usr/bin:/bin\nca_certificates=present\nca_cert_count=1\n",
    );
    expect(pathDuplicates.path.duplicates).toEqual(["/usr/bin"]);
    expect(
      pathDuplicates.issues.some(
        ({ check, message }) => check === "path" && message.includes("duplicate"),
      ),
    ).toBe(true);
    const emptyPath = parseEnvDoctorOutput("path=\nca_certificates=present\nca_cert_count=1\n");
    expect(emptyPath.path.missing).toEqual(["/usr/local/bin", "/usr/bin", "/bin"]);

    const caMissing = parseEnvDoctorOutput(
      "path=/usr/local/bin:/usr/bin:/bin\nca_certificates=missing\nca_tool=missing\n",
    );
    expect(caMissing.caCertificates).toEqual({ present: false, count: 0, toolPresent: false });
    expect(caMissing.issues.filter(({ check }) => check === "ca-certificates")).toHaveLength(2);
    expect(
      caMissing.issues.every(({ fix }) => fix?.includes("apk add --no-cache ca-certificates")),
    ).toBe(true);
    const caEmpty = parseEnvDoctorOutput(
      "path=/usr/local/bin:/usr/bin:/bin\nca_certificates=present\nca_cert_count=0\nca_tool=present\n",
    );
    expect(caEmpty.issues).toContainEqual(
      expect.objectContaining({
        check: "ca-certificates",
        message: expect.stringContaining("no certificates"),
      }),
    );

    const crlf = parseEnvDoctorOutput(
      "path=/usr/local/bin:/usr/bin:/bin\nca_certificates=present\nca_cert_count=5\ncrlf_script=scripts/setup.sh\ncrlf_script=scripts/run.sh\ncrlf_script=scripts/setup.sh\n",
    );
    expect(crlf.crlfScripts).toEqual(["scripts/setup.sh", "scripts/run.sh"]);
    expect(crlf.issues).toContainEqual(
      expect.objectContaining({
        check: "crlf-scripts",
        severity: "warning",
        message: expect.stringContaining("scripts/setup.sh, scripts/run.sh"),
        fix: expect.stringContaining("LF"),
      }),
    );

    const cacheStale = parseEnvDoctorOutput(
      "path=/usr/local/bin:/usr/bin:/bin\nca_certificates=present\nca_cert_count=5\nnpm_cache=present\nnpm_cache_kb=614400\nnpm_cache_stale_files=0\n",
    );
    expect(cacheStale.npmCache).toMatchObject({ present: true, sizeKb: 614400, stale: true });
    expect(cacheStale.issues).toContainEqual(
      expect.objectContaining({ check: "npm-cache", fix: "npm cache clean --force" }),
    );
    const cacheOldFiles = parseEnvDoctorOutput(
      "path=/usr/local/bin:/usr/bin:/bin\nca_certificates=present\nca_cert_count=5\nnpm_cache=present\nnpm_cache_kb=10\nnpm_cache_stale_files=2\n",
      { staleCacheDays: 10 },
    );
    expect(cacheOldFiles.npmCache.stale).toBe(true);
    expect(cacheOldFiles.issues.some(({ check }) => check === "npm-cache")).toBe(true);
    const cacheAbsent = parseEnvDoctorOutput(
      "path=/usr/local/bin:/usr/bin:/bin\nca_certificates=present\nca_cert_count=5\nnpm_cache=absent\n",
    );
    expect(cacheAbsent.npmCache).toEqual({
      present: false,
      sizeKb: 0,
      staleFiles: 0,
      stale: false,
    });
    expect(cacheAbsent.healthy).toBe(true);
    const cacheSmall = parseEnvDoctorOutput(
      "path=/usr/local/bin:/usr/bin:/bin\nca_certificates=present\nca_cert_count=5\nnpm_cache=present\nnpm_cache_kb=200\nnpm_cache_stale_files=0\n",
      { staleCacheKb: 100 },
    );
    expect(cacheSmall.npmCache.stale).toBe(true);

    const diskLow = parseEnvDoctorOutput(
      "path=/usr/local/bin:/usr/bin:/bin\nca_certificates=present\nca_cert_count=5\ndisk_total_kb=1000000\ndisk_avail_kb=102400\ndisk_use_pct=95%\n",
    );
    expect(diskLow.disk).toEqual({
      totalKb: 1000000,
      availableKb: 102400,
      usePercent: 95,
      lowSpace: true,
    });
    expect(diskLow.issues).toContainEqual(
      expect.objectContaining({ check: "disk-space", severity: "warning" }),
    );
    const diskCustom = parseEnvDoctorOutput(
      "path=/usr/local/bin:/usr/bin:/bin\nca_certificates=present\nca_cert_count=5\ndisk_avail_kb=10240\ndisk_use_pct=50%\n",
      { diskWarnMb: 10, diskWarnPercent: 80 },
    );
    expect(diskCustom.disk.lowSpace).toBe(false);
    const diskCustomWarn = parseEnvDoctorOutput(
      "path=/usr/local/bin:/usr/bin:/bin\nca_certificates=present\nca_cert_count=5\ndisk_avail_kb=10239\ndisk_use_pct=50%\n",
      { diskWarnMb: 10, diskWarnPercent: 80 },
    );
    expect(diskCustomWarn.disk.lowSpace).toBe(true);

    const malformed = parseEnvDoctorOutput(
      "garbage\n=value\npath=/usr/local/bin:/usr/bin:/bin\nca_certificates=present\nca_cert_count=5\nnpm_cache_kb=oops\ndisk_use_pct=abc\nunknown=1\n",
    );
    expect(malformed.healthy).toBe(true);
    expect(malformed.npmCache.sizeKb).toBe(0);
    expect(malformed.disk.usePercent).toBeUndefined();
    const empty = parseEnvDoctorOutput("");
    expect(empty.healthy).toBe(false);
    expect(empty.issues.length).toBeGreaterThan(0);
    expect(() => parseEnvDoctorOutput("", { diskWarnPercent: 0 })).toThrow("Disk warning percent");
  });
});

describe("#108 device compatibility documentation", () => {
  test("documents tested vivo hardware and every requested OEM honestly", () => {
    const doc = readFileSync("docs/DEVICE_COMPATIBILITY.md", "utf8");
    expect(doc).not.toContain("\r");
    for (const expected of [
      "vivo V2158",
      "Android 14",
      "Funtouch OS",
      "uid=2000(shell)",
      "non-root",
      "HyperOS",
      "ColorOS",
      "One UI",
      "Google Pixel",
      "Android 11",
      "Android 15",
      "Xiaomi",
      "Redmi",
      "POCO",
      "OPPO",
      "realme",
      "OnePlus",
      "Samsung",
    ]) {
      expect(doc).toContain(expected);
    }
    expect(doc).toContain("not");
    expect(doc).toContain("verified");
    expect(doc).toContain("Shizuku");
    expect(doc).toContain("SAF");
  });
});

describe("Chrome 90 and line-ending constraints", () => {
  test("new source modules avoid banned APIs and use LF endings", () => {
    const files = [
      "src/ui/SnippetVault.tsx",
      "src/tools/persistentShell.ts",
      "src/tools/pkgHelper.ts",
      "src/tools/previewServer.ts",
      "src/tools/ghActions.ts",
      "src/tools/releaseAssistant.ts",
      "src/tools/sshProfiles.ts",
      "src/tools/envDoctor.ts",
      "src/ui/sidecars/sovereignPanelsRuntime.ts",
    ];
    const banned =
      /\.at\(-1\)|structuredClone\(|AbortSignal\.timeout\(|:has\(|@container|container-type|popover|color-mix\(/;
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      expect(source).not.toContain("\r");
      expect(source).not.toMatch(banned);
    }
  });
});
