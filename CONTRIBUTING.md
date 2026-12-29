# Contributing to Agent Pungoe

Use Node.js 22 or newer and run these checks from the repository root.

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

Install the resulting `plugin.zip` through Acode's local plugin picker. `npm run dev` serves rebuilds on port 3000. Keep `dist/main.js` below 3.10 MB (3,100,000 bytes) and runtime code compatible with Chrome 90 Android WebView.

Open a focused PR with the problem, the changes, and the checks you ran. For Android behavior, record the Acode, OS, and WebView versions and whether you used SAF or Terminal. Share sanitized logs. Run `npm run fmt:check` for formatting. See the [development reference](docs/development.md) for the extension API and device regression checks.

Contributions are licensed under [MIT](LICENSE). Preserve upstream Acode Foundation credit.
