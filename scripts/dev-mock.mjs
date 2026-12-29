#!/usr/bin/env node
/**
 * Dev Mock WebView Harness (#110): zero-dependency static server for `dist/`.
 *
 * Serves the built plugin assets on loopback (`127.0.0.1:4173` by default) and exposes
 * `/` as a small desktop-Chrome harness with an in-memory `window.acode` API stub.
 * Only Node built-ins are used; the server never binds non-loopback hosts and never
 * executes project code.
 */
import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 4173;
export const HEALTH_PATH = "/__health";
export const MOCK_SCRIPT_PATH = "/__mock__/acode.js";
export const MOCK_SCRIPT_ALIAS_PATH = "/mock-acode.js";
export const DEFAULT_DIST_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "dist",
);

const USAGE = `Usage: node scripts/dev-mock.mjs [options]

Serves dist/ on a loopback-only static server with a desktop-Chrome harness at /.

Options:
  -p, --port <port>   Port to listen on (default: 4173, env: DEV_MOCK_PORT)
  -H, --host <host>   Loopback host: 127.0.0.1, ::1 or localhost (env: DEV_MOCK_HOST)
      --dist <dir>    Directory to serve (default: repo dist/)
  -h, --help          Show this help

Routes:
  /                   Dev mock harness (stubs window.acode)
  /__mock__/acode.js  In-memory Acode API stub script
  /__health           JSON health check
  /<file>             Static files from dist/ (no directory listing)

The server binds loopback only: 127.0.0.1, ::1 or localhost.`;

const CONTENT_TYPES = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".sh": "text/x-shellscript; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".zip": "application/zip",
};

function contentTypeForPath(filePath) {
  return CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export function isLoopbackHost(host) {
  if (typeof host !== "string") return false;
  let value = host.trim().toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  return value === "127.0.0.1" || value === "::1" || value === "localhost";
}

export function validateDevMockHost(host) {
  if (typeof host !== "string" || !host.trim()) {
    throw new Error("Dev mock host must be a loopback address (127.0.0.1, ::1 or localhost).");
  }
  let value = host.trim();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  if (!isLoopbackHost(value)) {
    throw new Error(
      `Refusing to bind the dev mock server to non-loopback host "${host}". Use 127.0.0.1, ::1 or localhost.`,
    );
  }
  return value.toLowerCase() === "localhost" ? "localhost" : value;
}

export function validateDevMockPort(value) {
  const text =
    typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!/^\d{1,5}$/.test(text)) {
    throw new Error("Dev mock port must be a whole number from 0 to 65535.");
  }
  const port = Number(text);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("Dev mock port must be a whole number from 0 to 65535.");
  }
  return port;
}

export function resolveDevMockConfig({ env = process.env, argv = process.argv.slice(2) } = {}) {
  let help = false;
  let host;
  let port;
  let distDir;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--host" || arg === "-H") {
      const next = argv[index + 1];
      if (next === undefined) throw new Error("Missing value for --host.");
      host = next;
      index += 1;
      continue;
    }
    if (arg.startsWith("--host=")) {
      host = arg.slice("--host=".length);
      continue;
    }
    if (arg === "--port" || arg === "-p") {
      const next = argv[index + 1];
      if (next === undefined) throw new Error("Missing value for --port.");
      port = next;
      index += 1;
      continue;
    }
    if (arg.startsWith("--port=")) {
      port = arg.slice("--port=".length);
      continue;
    }
    if (arg === "--dist") {
      const next = argv[index + 1];
      if (next === undefined) throw new Error("Missing value for --dist.");
      distDir = next;
      index += 1;
      continue;
    }
    if (arg.startsWith("--dist=")) {
      distDir = arg.slice("--dist=".length);
      continue;
    }
    throw new Error(`Unknown option: ${arg}. Use --help for usage.`);
  }
  if (help) {
    return {
      help: true,
      host: DEFAULT_HOST,
      port: DEFAULT_PORT,
      distDir: DEFAULT_DIST_DIR,
    };
  }
  const envHost = typeof env.DEV_MOCK_HOST === "string" ? env.DEV_MOCK_HOST.trim() : "";
  const envPort = typeof env.DEV_MOCK_PORT === "string" ? env.DEV_MOCK_PORT.trim() : "";
  const envDist = typeof env.DEV_MOCK_DIST === "string" ? env.DEV_MOCK_DIST.trim() : "";
  const resolvedDist = distDir ?? envDist;
  if (typeof resolvedDist === "string" && resolvedDist.includes("\0")) {
    throw new Error("Dev mock dist directory cannot contain NUL bytes.");
  }
  return {
    help: false,
    host: validateDevMockHost(host ?? (envHost || DEFAULT_HOST)),
    port: validateDevMockPort(port ?? (envPort || DEFAULT_PORT)),
    distDir: path.resolve(resolvedDist || DEFAULT_DIST_DIR),
  };
}

function mockAcodeBootstrap() {
  var root =
    typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : null;
  if (!root) return;
  if (root.acode && root.acode.__mock === true) return;

  function log(method, args) {
    try {
      if (typeof console !== "undefined" && typeof console[method] === "function") {
        console[method].apply(console, args);
      }
    } catch {
      // Console access is best-effort in restricted WebViews.
    }
  }

  function normalizeUrl(url) {
    var value = String(url == null ? "" : url)
      .trim()
      .replace(/\\/g, "/");
    if (!value) return "";
    var match = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([\s\S]*)$/.exec(value);
    var prefix = "";
    var rest = value;
    if (match) {
      prefix = match[1];
      rest = match[2];
    }
    var leading = rest.charAt(0) === "/" ? "/" : "";
    var parts = rest.split("/").filter(function (part) {
      return part.length > 0;
    });
    var out = prefix + leading + parts.join("/");
    if (!prefix && out.length > 1) out = out.replace(/\/+$/, "");
    return out || (prefix ? prefix : "/");
  }

  function joinUrl() {
    var parts = [];
    for (var index = 0; index < arguments.length; index += 1) {
      var argument = arguments[index];
      if (argument === undefined || argument === null || String(argument) === "") continue;
      parts.push(String(argument));
    }
    if (!parts.length) return "";
    var out = parts[0];
    for (var next = 1; next < parts.length; next += 1) {
      out = out.replace(/\/+$/, "") + "/" + parts[next].replace(/^\/+/, "");
    }
    return normalizeUrl(out) || "/";
  }

  function parentUrl(url) {
    var normalized = normalizeUrl(url);
    var index = normalized.lastIndexOf("/");
    if (index <= 2) return normalized;
    return normalized.slice(0, index) || "/";
  }

  function baseName(url) {
    var normalized = normalizeUrl(url);
    return normalized.slice(normalized.lastIndexOf("/") + 1);
  }

  var store = {
    files: new Map(),
    dirs: new Map(),
    toasts: [],
    notifications: [],
    commands: new Map(),
    definitions: new Map(),
    registrations: new Map(),
    pluginInits: new Map(),
    pluginUnmounts: new Map(),
  };
  store.dirs.set("file:///storage", true);
  store.dirs.set("file:///storage/emulated/0", true);

  function pathExists(url) {
    return store.files.has(url) || store.dirs.has(url);
  }

  function ensureParent(url) {
    var parent = parentUrl(url);
    while (parent && parent !== "/" && parent !== url) {
      store.dirs.set(parent, true);
      var next = parentUrl(parent);
      if (next === parent) break;
      parent = next;
    }
  }

  function removeTree(target) {
    var prefix = target + "/";
    var filesToDelete = [];
    var dirsToDelete = [];
    store.files.forEach(function (_value, key) {
      if (key.indexOf(prefix) === 0) filesToDelete.push(key);
    });
    store.dirs.forEach(function (_value, key) {
      if (key === target || key.indexOf(prefix) === 0) dirsToDelete.push(key);
    });
    filesToDelete.forEach(function (key) {
      store.files.delete(key);
    });
    dirsToDelete.forEach(function (key) {
      store.dirs.delete(key);
    });
  }

  function makeFs(url) {
    var target = normalizeUrl(url);
    return {
      url: target,
      exists: async function () {
        return pathExists(target);
      },
      stat: async function () {
        if (!pathExists(target)) throw new Error("ENOENT: " + target);
        var value = store.files.get(target);
        return {
          url: target,
          name: baseName(target),
          isFile: store.files.has(target),
          isDirectory: store.dirs.has(target),
          size:
            typeof value === "string"
              ? value.length
              : value && value.byteLength
                ? value.byteLength
                : 0,
        };
      },
      readFile: async function (encoding) {
        if (!store.files.has(target)) throw new Error("ENOENT: " + target);
        var value = store.files.get(target);
        if (encoding === "utf-8" || encoding === "utf8") {
          if (typeof value === "string") return value;
          if (typeof TextDecoder !== "undefined" && value && value.byteLength !== undefined) {
            return new TextDecoder().decode(value);
          }
          return String(value == null ? "" : value);
        }
        return value;
      },
      writeFile: async function (content) {
        ensureParent(target);
        store.files.set(target, content);
        return target;
      },
      createFile: async function (name, content) {
        var created = joinUrl(target, name);
        ensureParent(created);
        store.files.set(created, content === undefined ? "" : content);
        return created;
      },
      createDirectory: async function (name) {
        var created = joinUrl(target, name);
        ensureParent(created);
        store.dirs.set(created, true);
        return created;
      },
      lsDir: async function () {
        var prefix = target.slice(-1) === "/" ? target : target + "/";
        var entries = [];
        var seen = {};
        store.dirs.forEach(function (_value, key) {
          if (key !== target && key.indexOf(prefix) === 0) {
            var name = key.slice(prefix.length);
            if (name && name.indexOf("/") < 0 && !seen[name]) {
              seen[name] = true;
              entries.push({ name: name, isFile: false, isDirectory: true, url: key });
            }
          }
        });
        store.files.forEach(function (_value, key) {
          if (key.indexOf(prefix) === 0) {
            var name = key.slice(prefix.length);
            if (name && name.indexOf("/") < 0 && !seen[name]) {
              seen[name] = true;
              entries.push({ name: name, isFile: true, isDirectory: false, url: key });
            }
          }
        });
        entries.sort(function (left, right) {
          return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
        });
        return entries;
      },
      delete: async function () {
        if (store.files.has(target)) {
          store.files.delete(target);
          return;
        }
        if (store.dirs.has(target)) {
          removeTree(target);
          return;
        }
        throw new Error("ENOENT: " + target);
      },
      renameTo: async function (newName) {
        var renamed = joinUrl(parentUrl(target), newName);
        ensureParent(renamed);
        if (store.files.has(target)) {
          var value = store.files.get(target);
          store.files.delete(target);
          store.files.set(renamed, value);
          return renamed;
        }
        if (store.dirs.has(target)) {
          var prefix = target + "/";
          var oldDirs = [];
          var oldFiles = [];
          store.dirs.forEach(function (_value, key) {
            if (key === target || key.indexOf(prefix) === 0) oldDirs.push(key);
          });
          store.files.forEach(function (_value, key) {
            if (key.indexOf(prefix) === 0) oldFiles.push(key);
          });
          oldDirs.forEach(function (key) {
            var value = key === target ? renamed : renamed + key.slice(target.length);
            store.dirs.delete(key);
            store.dirs.set(value, true);
          });
          oldFiles.forEach(function (key) {
            var fileValue = store.files.get(key);
            var value = renamed + key.slice(target.length);
            store.files.delete(key);
            store.files.set(value, fileValue);
          });
          return renamed;
        }
        throw new Error("ENOENT: " + target);
      },
      moveTo: async function (directoryUrl) {
        var destination = joinUrl(directoryUrl, baseName(target));
        if (store.files.has(target)) {
          var value = store.files.get(target);
          ensureParent(destination);
          store.files.delete(target);
          store.files.set(destination, value);
          return destination;
        }
        if (store.dirs.has(target)) {
          var prefix = target + "/";
          var oldFiles = [];
          var oldDirs = [];
          store.files.forEach(function (_value, key) {
            if (key.indexOf(prefix) === 0) oldFiles.push(key);
          });
          store.dirs.forEach(function (_value, key) {
            if (key === target || key.indexOf(prefix) === 0) oldDirs.push(key);
          });
          ensureParent(destination);
          oldDirs.forEach(function (key) {
            var value = key === target ? destination : destination + key.slice(target.length);
            store.dirs.delete(key);
            store.dirs.set(value, true);
          });
          oldFiles.forEach(function (key) {
            var fileValue = store.files.get(key);
            var value = destination + key.slice(target.length);
            store.files.delete(key);
            store.files.set(value, fileValue);
          });
          return destination;
        }
        throw new Error("ENOENT: " + target);
      },
      copyTo: async function (directoryUrl) {
        var destination = joinUrl(directoryUrl, baseName(target));
        if (store.files.has(target)) {
          ensureParent(destination);
          store.files.set(destination, store.files.get(target));
          return destination;
        }
        throw new Error("ENOENT: " + target);
      },
    };
  }

  function MockEditorFile(name, options) {
    this.name = String(name || "Untitled");
    this.uri = options && options.uri ? options.uri : null;
    this.render = !!(options && options.render);
    this.isUnsaved = false;
    this.readOnly = false;
    this.loaded = true;
    this.markChanged = false;
    this.onclose = undefined;
    this.session = {
      getValue: function () {
        return "";
      },
      setValue: function () {},
    };
  }
  MockEditorFile.prototype.setText = function () {};
  MockEditorFile.prototype.getText = function () {
    return "";
  };
  MockEditorFile.prototype.remove = function () {
    return Promise.resolve();
  };
  MockEditorFile.prototype.write = function () {
    return Promise.resolve();
  };

  function openFolderStub() {
    return {
      add: function () {},
      removeItem: function () {},
      renameItem: function () {},
      create: function () {},
      remove: function () {},
    };
  }

  var acode = {
    __mock: true,
    version: "dev-mock",
    plugin: {
      id: "id.kuuhakuid.pungoe",
      name: "Agent Pungoe",
      version: "dev-mock",
    },
    require: function (name) {
      var key = String(name);
      if (store.definitions.has(key)) return store.definitions.get(key);
      if (store.registrations.has(key)) return store.registrations.get(key);
      switch (key) {
        case "fsOperation":
        case "fs":
          return makeFs;
        case "toast":
          return acode.toast;
        case "openfolder":
        case "openFolder":
          return openFolderStub();
        case "actionStack":
          return {
            push: function () {},
            pop: function () {},
            has: function () {
              return false;
            },
            get: function () {
              return null;
            },
          };
        case "settings":
          return {
            value: {
              keyboardMode: "default",
              fileBrowser: { showHiddenFiles: false },
              excludeFolders: [],
            },
          };
        case "config":
          return { HAS_PRO: false };
        case "themes":
        case "editorThemes":
          return {
            list: function () {
              return [];
            },
          };
        case "commands":
          return { registry: store.commands };
        case "helpers":
          return {
            getFileName: function (url) {
              return baseName(url);
            },
            isFile: function (url) {
              return store.files.has(normalizeUrl(url));
            },
            isDirectory: function (url) {
              return store.dirs.has(normalizeUrl(url));
            },
          };
        case "fileBrowser":
          return {
            pickFile: function () {
              return Promise.resolve(null);
            },
            createFile: function () {},
            openFile: function () {},
          };
        case "fileList":
          return {
            get: function () {
              return [];
            },
          };
        case "fileIndex":
          return {
            supports: function () {
              return false;
            },
            whenReady: function () {
              return Promise.resolve();
            },
            scan: function () {
              return Promise.resolve();
            },
            query: function () {
              return Promise.resolve({ entries: [], hasMore: false, cursor: null });
            },
          };
        case "sidebarApps":
          return {
            add: function () {},
            remove: function () {},
          };
        case "EditorFile":
          return MockEditorFile;
        case "webview":
          return {
            load: function () {
              return Promise.resolve();
            },
          };
        case "select":
          return function () {
            return Promise.resolve(null);
          };
        case "keyboard":
          return {
            on: function () {},
            off: function () {},
          };
        case "terminal":
          return { moreOptions: {} };
        case "selectionMenu":
          return { add: function () {} };
        case "codeHighlight":
          return {
            highlight: function () {},
          };
        case "Url":
          return {
            parse: function (value) {
              try {
                return new URL(String(value));
              } catch {
                return null;
              }
            },
          };
        default:
          return undefined;
      }
    },
    fsOperation: function (url) {
      return makeFs(url);
    },
    joinUrl: joinUrl,
    toast: function (message) {
      var text = String(message == null ? "" : message);
      store.toasts.push(text);
      log("info", ["[acode.toast]", text]);
      try {
        if (typeof root.__acodeDevMockOnToast === "function") {
          root.__acodeDevMockOnToast(text);
        }
      } catch {
        // Optional harness callback.
      }
      return undefined;
    },
    pushNotification: function (title, message, options) {
      var entry = {
        title: String(title == null ? "" : title),
        message: String(message == null ? "" : message),
        options: options || {},
      };
      store.notifications.push(entry);
      log("info", ["[acode.notification]", entry.title, entry.message]);
      return undefined;
    },
    define: function (name, value) {
      store.definitions.set(String(name), value);
      return value;
    },
    register: function (name, value) {
      store.registrations.set(String(name), value);
      return value;
    },
    addCommand: function (command) {
      var id =
        command && typeof command === "object"
          ? String(command.name || command.id || command)
          : String(command);
      store.commands.set(id, command);
      return command;
    },
    removeCommand: function (name) {
      return store.commands.delete(String(name));
    },
    setPluginInit: function (id, callback) {
      store.pluginInits.set(String(id), callback);
      return callback;
    },
    setPluginUnmount: function (id, callback) {
      store.pluginUnmounts.set(String(id), callback);
      return callback;
    },
    newEditorFile: function (name, options) {
      return new MockEditorFile(name, options);
    },
    prompt: function () {
      return Promise.resolve(null);
    },
    installPlugin: function () {
      return Promise.resolve();
    },
    reject: function () {},
  };

  root.acode = acode;
  root.__ACODE_DEV_MOCK__ = true;
  root.__mockAcode = {
    store: store,
    files: store.files,
    dirs: store.dirs,
    acode: acode,
    joinUrl: joinUrl,
    reset: function () {
      store.files.clear();
      store.dirs.clear();
      store.dirs.set("file:///storage", true);
      store.dirs.set("file:///storage/emulated/0", true);
      store.toasts.length = 0;
      store.notifications.length = 0;
      store.commands.clear();
      store.definitions.clear();
      store.registrations.clear();
      store.pluginInits.clear();
      store.pluginUnmounts.clear();
    },
  };
}

export const MOCK_ACODE_JS = `(${mockAcodeBootstrap.toString()})();\n`;

function harnessInlineScript() {
  function setStatus(message, isError) {
    var node = document.getElementById("status");
    if (!node) return;
    node.textContent = message;
    node.className = isError ? "status error" : "status";
  }

  function on(id, handler) {
    var node = document.getElementById(id);
    if (node) node.addEventListener("click", handler);
  }

  function showApi() {
    var acode = window.acode;
    var target = document.getElementById("api-list");
    if (!target) return;
    if (!acode) {
      target.textContent = "window.acode stub is not loaded.";
      return;
    }
    var plugin = acode.plugin || {};
    target.textContent = [
      "window.acode stub version: " + String(acode.version || "dev-mock"),
      "plugin: " + String(plugin.id || "unknown") + " / " + String(plugin.name || "Agent Pungoe"),
      "methods: " + Object.keys(acode).sort().join(", "),
      "in-memory files: " + String(window.__mockAcode ? window.__mockAcode.files.size : 0),
    ].join("\n");
  }

  window.__acodeDevMockOnToast = function (message) {
    setStatus("acode.toast: " + String(message), false);
  };

  function start() {
    var acode = window.acode;
    if (!acode) {
      setStatus("window.acode stub failed to load. Reload the harness.", true);
      return;
    }
    on("load-main", function () {
      var previous = document.getElementById("dev-mock-main-script");
      if (previous && previous.parentNode) previous.parentNode.removeChild(previous);
      setStatus("Loading /main.js ...", false);
      var script = document.createElement("script");
      script.id = "dev-mock-main-script";
      script.src = "/main.js?dev-mock=" + String(Date.now());
      script.onload = function () {
        setStatus("Loaded /main.js with the in-memory acode stub active.", false);
      };
      script.onerror = function () {
        setStatus("Could not load /main.js. Run `npm run build` to populate dist/.", true);
      };
      document.head.appendChild(script);
    });
    on("toast-test", function () {
      acode.toast("Hello from the dev-mock harness");
    });
    on("show-api", function () {
      showApi();
      setStatus("Refreshed stub API summary.", false);
    });
    var health = document.getElementById("health");
    if (health && typeof fetch === "function") {
      fetch("/__health", { cache: "no-store" })
        .then(function (response) {
          return response.json();
        })
        .then(function (data) {
          health.textContent = JSON.stringify(data);
        })
        .catch(function () {
          health.textContent = "unavailable";
        });
    }
    showApi();
    setStatus("Ready: acode stub loaded in memory only.", false);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
}

const HARNESS_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Agent Pungoe Dev Mock Harness</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
    body { margin: 0; padding: 24px; line-height: 1.5; max-width: 880px; margin-inline: auto; }
    h1 { font-size: 1.35rem; margin: 0 0 4px; }
    p { margin: 0 0 12px; opacity: 0.85; }
    .panel { border: 1px solid #8884; border-radius: 10px; padding: 14px 16px; margin: 14px 0; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 10px 0; }
    button { font: inherit; padding: 6px 12px; border-radius: 8px; border: 1px solid #8886; background: #8881; cursor: pointer; }
    button:hover { background: #8882; }
    pre { margin: 8px 0 0; padding: 10px; border-radius: 8px; background: #8881; overflow: auto; white-space: pre-wrap; word-break: break-word; font-size: 0.85rem; }
    .status { margin-top: 10px; font-weight: 600; }
    .status.error { color: #c0392b; }
    a { color: inherit; }
    code { font-size: 0.9em; }
  </style>
</head>
<body>
  <h1>Agent Pungoe Dev Mock Harness</h1>
  <p>Static preview server for built <code>dist/</code> assets with a safe, in-memory <code>window.acode</code> stub. No native filesystem, shell or network bridge is available here.</p>

  <div class="panel">
    <strong>1. Acode API stub</strong>
    <p>The stub is loaded from <a href="/__mock__/acode.js"><code>/__mock__/acode.js</code></a> before any asset runs. It provides <code>acode.require</code>, <code>acode.fsOperation</code>, <code>acode.joinUrl</code>, <code>acode.toast</code>, <code>acode.define</code>, <code>acode.register</code>, <code>acode.plugin</code> and related no-op modules backed by memory.</p>
    <div class="actions">
      <button type="button" id="show-api">Show stub API</button>
      <button type="button" id="toast-test">Test acode.toast</button>
    </div>
    <pre id="api-list">Loading stub...</pre>
  </div>

  <div class="panel">
    <strong>2. Load built plugin</strong>
    <p>Load the built <a href="/main.js"><code>/main.js</code></a> bundle into this page once <code>npm run build</code> has populated <code>dist/</code>.</p>
    <div class="actions">
      <button type="button" id="load-main">Load main.js</button>
    </div>
    <div id="status" class="status" role="status">Starting dev-mock harness...</div>
  </div>

  <div class="panel">
    <strong>3. Server health</strong>
    <p>Health endpoint: <a href="/__health"><code>/__health</code></a></p>
    <pre id="health">Checking...</pre>
  </div>

  <script src="/__mock__/acode.js"></script>
  <script>(${harnessInlineScript.toString()})();</script>
</body>
</html>
`;

function setSecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
}

function sendText(res, status, body, headers = {}, headOnly = false) {
  setSecurityHeaders(res);
  res.statusCode = status;
  if (headers && typeof headers === "object") {
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  }
  if (!res.getHeader("Content-Type")) res.setHeader("Content-Type", "text/plain; charset=utf-8");
  const payload = body.endsWith("\n") ? body : `${body}\n`;
  res.setHeader("Content-Length", Buffer.byteLength(payload));
  res.end(headOnly ? undefined : payload);
}

function sendJson(res, status, value, method = "GET") {
  setSecurityHeaders(res);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  const body = `${JSON.stringify(value)}\n`;
  res.setHeader("Content-Length", Buffer.byteLength(body));
  res.end(method === "HEAD" ? undefined : body);
}

function sendHtml(res, status, html, method = "GET") {
  setSecurityHeaders(res);
  res.statusCode = status;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(html));
  res.end(method === "HEAD" ? undefined : html);
}

function sendMethodNotAllowed(res, method) {
  sendText(
    res,
    405,
    "Method not allowed. Use GET or HEAD.",
    { Allow: "GET, HEAD" },
    method === "HEAD",
  );
}

function sendNotFound(res, distDir, headOnly) {
  if (!existsSync(distDir)) {
    sendText(
      res,
      404,
      'Not found. The dist/ directory is missing; run "npm run build" first.',
      {},
      headOnly,
    );
    return;
  }
  sendText(
    res,
    404,
    'Not found. The dev mock serves built files from dist/; run "npm run build" if this asset is missing.',
    {},
    headOnly,
  );
}

function serveHarness(res, method) {
  sendHtml(res, 200, HARNESS_HTML, method);
}

function serveMockScript(res, method) {
  sendText(
    res,
    200,
    MOCK_ACODE_JS,
    { "Content-Type": "text/javascript; charset=utf-8" },
    method === "HEAD",
  );
}

function serveStatic(req, res, distDir, pathname, method) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    sendText(res, 400, "Bad request: invalid URL encoding.", {}, method === "HEAD");
    return;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) {
    sendText(res, 400, "Bad request: unsafe path.", {}, method === "HEAD");
    return;
  }
  const segments = decoded.split("/");
  if (segments.some((segment) => segment === "..")) {
    sendText(res, 403, "Forbidden.", {}, method === "HEAD");
    return;
  }
  const relative = decoded.replace(/^\/+/, "");
  if (!relative) {
    sendNotFound(res, distDir, method === "HEAD");
    return;
  }
  const distRoot = path.resolve(distDir);
  if (!existsSync(distRoot)) {
    sendNotFound(res, distDir, method === "HEAD");
    return;
  }
  const resolved = path.resolve(distRoot, relative);
  const distPrefix = distRoot.endsWith(path.sep) ? distRoot : `${distRoot}${path.sep}`;
  if (resolved !== distRoot && !resolved.startsWith(distPrefix)) {
    sendText(res, 403, "Forbidden.", {}, method === "HEAD");
    return;
  }
  let realRoot;
  let realPath;
  let stats;
  try {
    realRoot = realpathSync(distRoot);
    stats = statSync(resolved);
    realPath = realpathSync(resolved);
  } catch {
    sendNotFound(res, distDir, method === "HEAD");
    return;
  }
  const realPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  if (realPath !== realRoot && !realPath.startsWith(realPrefix)) {
    sendText(res, 403, "Forbidden.", {}, method === "HEAD");
    return;
  }
  if (!stats.isFile()) {
    sendNotFound(res, distDir, method === "HEAD");
    return;
  }
  setSecurityHeaders(res);
  res.statusCode = 200;
  res.setHeader("Content-Type", contentTypeForPath(realPath));
  res.setHeader("Content-Length", String(stats.size));
  if (method === "HEAD") {
    res.end();
    return;
  }
  const stream = createReadStream(realPath);
  stream.on("error", () => {
    if (!res.headersSent) {
      sendNotFound(res, distDir, false);
    } else {
      res.destroy();
    }
  });
  res.on("close", () => {
    stream.destroy();
  });
  stream.pipe(res);
}

function handleRequest(req, res, { distDir }) {
  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    sendMethodNotAllowed(res, method);
    return;
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
  } catch {
    sendText(res, 400, "Bad request.", {}, method === "HEAD");
    return;
  }
  const pathname = parsedUrl.pathname;
  if (pathname === HEALTH_PATH) {
    sendJson(
      res,
      200,
      {
        ok: true,
        service: "agent-pungoe-dev-mock",
        distAvailable: existsSync(path.resolve(distDir)),
      },
      method,
    );
    return;
  }
  if (pathname === MOCK_SCRIPT_PATH || pathname === MOCK_SCRIPT_ALIAS_PATH) {
    serveMockScript(res, method);
    return;
  }
  if (pathname === "/" || pathname === "/index.html" || pathname === "/dev-mock.html") {
    serveHarness(res, method);
    return;
  }
  serveStatic(req, res, distDir, pathname, method);
}

/**
 * Create the static dev-mock HTTP server without starting it.
 * @param {{ distDir?: string }} [options]
 */
export function createDevMockServer(options = {}) {
  const distDir = path.resolve(options.distDir ?? DEFAULT_DIST_DIR);
  const server = createServer((req, res) => {
    try {
      handleRequest(req, res, { distDir });
    } catch {
      if (!res.headersSent) {
        sendText(res, 500, "Internal dev mock error.");
      } else {
        res.destroy();
      }
    }
  });
  server.distDir = distDir;
  return server;
}

function formatUrlHost(host) {
  return host.includes(":") ? `[${host}]` : host;
}

/**
 * Start the dev-mock server on a loopback host.
 * @param {{ host?: string, port?: number|string, distDir?: string }} [options]
 */
export async function startDevMockServer(options = {}) {
  const host = validateDevMockHost(options.host ?? DEFAULT_HOST);
  const port = validateDevMockPort(options.port ?? DEFAULT_PORT);
  const distDir = path.resolve(options.distDir ?? DEFAULT_DIST_DIR);
  const server = createDevMockServer({ distDir });
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
  const address = server.address();
  const actualPort = address && typeof address === "object" ? address.port : port;
  return {
    server,
    host,
    port: actualPort,
    distDir,
    url: `http://${formatUrlHost(host)}:${actualPort}`,
  };
}

async function main() {
  let config;
  try {
    config = resolveDevMockConfig();
  } catch (error) {
    console.error(`[dev-mock] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
  if (config.help) {
    console.log(USAGE);
    return;
  }
  let started;
  try {
    started = await startDevMockServer({
      host: config.host,
      port: config.port,
      distDir: config.distDir,
    });
  } catch (error) {
    console.error(
      `[dev-mock] Failed to start on ${config.host}:${config.port}: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
    return;
  }
  const { server, url, distDir } = started;
  const distAvailable = existsSync(distDir);
  console.log(`[dev-mock] Agent Pungoe dev mock harness listening on ${url}`);
  console.log(
    `[dev-mock] serving ${distAvailable ? "dist/" : "dist/ (missing; run npm run build)"} from ${distDir}`,
  );
  console.log(`[dev-mock] open ${url}/ in desktop Chrome; press Ctrl+C to stop.`);
  let closing = false;
  const shutdown = (signal) => {
    if (closing) {
      process.exit(0);
      return;
    }
    closing = true;
    console.log(`\n[dev-mock] ${signal} received; shutting down.`);
    const forceExit = setTimeout(() => process.exit(0), 1_500);
    if (typeof forceExit.unref === "function") forceExit.unref();
    server.close(() => {
      clearTimeout(forceExit);
      process.exit(0);
    });
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(path.resolve(process.argv[1]));
    return selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  void main();
}
