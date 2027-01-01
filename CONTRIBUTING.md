# Contributing to Agent Pungoe

Thanks for helping improve Agent Pungoe. Keep pull requests focused, small, and written in crisp English.

## Fork and Pull Request Flow

1. Fork [KuuhakuID/agent-pungoe](https://github.com/KuuhakuID/agent-pungoe) and create a topic branch from `main`.
2. Make the smallest change that solves the problem, including tests for new behavior.
3. Run the checks below from the repository root.
4. Open a pull request using the repository template and describe the problem, the fix, and the checks you ran.
5. Keep the namespace original: own identifiers use `pungoe` / `agent-pungoe`, only the host contract keeps `acode` (`acode.*` API, `Acode.*` types, `com.foxdebug.acode`). Run `npx vitest run tests/namespaceGuard.test.ts`; do not remove the MIT notice in `LICENSE`.

## Setup and Required Checks

Use Node.js 22 or newer.

```sh
npm ci
npx oxfmt --check
npx oxlint
npx tsc --noEmit
npx vitest run --maxWorkers=2
npm run build
```

- `npx oxfmt --check` must pass. Run `npm run fmt` to format your edits, and keep LF line endings.
- `npx oxlint` and `npx tsc --noEmit` must exit cleanly.
- `npx vitest run --maxWorkers=2` must pass. If you add or change tests, update the counts in `readme.md` when appropriate.
- `npm run build` must pass. It enforces the production bundle budget and sidecar checks.

## Chrome 90 WebView Compatibility

The plugin runs inside Acode's Android WebView targeting Chrome 90. Do not introduce newer APIs or CSS, including:

- `Array.prototype.at(-1)`
- `structuredClone(`
- `AbortSignal.timeout(`
- `color-mix(`
- `:has(`
- `@container` or `container-type`
- `popover`

Keep UI panels lazy-loaded in sidecars. New sidecar UI belongs in `src/ui/SovereignPanels.tsx` or another existing lazy sidecar entry so `dist/main.js` does not grow.

## Bundle Budget

`dist/main.js` must stay under `3,100,000 B` (3.10 MB). Avoid adding heavy dependencies to the main bundle; verify `npm run build` reports byte headroom and keeps all sidecars present.

## Privacy and No-Secrets Rules

- Never commit API keys, tokens, credentials, `.env` files, private logs, or `opencode-seed.json`.
- Use placeholders such as `sk-placeholder` in tests, docs, and examples.
- Redact secrets from diagnostics, transcripts, and issues. Report security problems privately as described in [SECURITY.md](SECURITY.md).
- Crop personal notifications from screenshots and include no device-identifying data.
- `opencode-seed.json`, `.env*`, and `CONTRIBUTING.md` are excluded from `plugin.zip`; do not add private files to `dist/`.

## Device and Documentation Notes

When changing Android behavior, record the Acode, Android, and WebView versions plus SAF or Terminal mode in your pull request. Share sanitized logs only. See [docs/development.md](docs/development.md) for the extension API and device regression checks.

Contributions are licensed under [MIT](LICENSE).
