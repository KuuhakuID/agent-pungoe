## Summary

Describe the problem and the exact change.

## Testing and Verification

- [ ] `npm ci` completed on Node.js 22+
- [ ] `npx oxfmt --check` passes
- [ ] `npx oxlint` passes
- [ ] `npx tsc --noEmit` passes
- [ ] `npx vitest run --maxWorkers=2` passes
- [ ] `npm run build` passes the `< 3,100,000 B` main bundle budget and sidecar checks

## Chrome 90 WebView and Sidecar Safety

- [ ] No banned WebView APIs or CSS: `.at(-1)`, `structuredClone(`, `AbortSignal.timeout(`, `color-mix(`, `:has(`, `@container`, `popover`
- [ ] New UI stays in lazy sidecars so `dist/main.js` gains no bytes
- [ ] Source and workflow edits use LF line endings

## Privacy and Security

- [ ] No secrets, tokens, API keys, `.env*`, `opencode-seed.json`, or private logs committed
- [ ] Screenshots are sanitized and contain no personal notifications or device identifiers
- [ ] `plugin.zip` exclusions remain intact (`opencode-seed.json`, `.env*`, `CONTRIBUTING.md`)

## Docs and Compatibility

- [ ] `readme.md`, `FEATURES.md`, or `changelogs.md` updated when behavior changes
- [ ] Android testing notes include Acode, OS, WebView versions, and SAF vs. Terminal mode (if applicable)
- [ ] Upstream Acode Foundation credit and `plugin.json` contributor metadata preserved
