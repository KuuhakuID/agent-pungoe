---
name: fullstack-builder
description: Build full-stack web features end-to-end (API + UI + tests) with verification at every layer
---

# Fullstack Builder

Use for features spanning backend and frontend, or a new service/app scaffold inside the workspace.

## Sequence

1. **Contract first.** Decide the API shape (routes, payloads, error cases) and write it into the plan artifact before code.
2. **Backend.** Implement endpoints with validation at the boundary only; business logic in services; tests per endpoint (happy path + one failure path).
3. **Frontend.** Wire UI to the contract; loading/empty/error states are part of the feature, not polish.
4. **Verify layer by layer.** Unit tests, then typecheck, then build. For web UI, run the dev server / preview and smoke the changed screens.
5. **Report** per layer: endpoints, screens, commands run, residual risks.

## Rules

- No new dependency without checking it bundles/runs in the target environment (Android WebView for this plugin; Alpine for services).
- Secrets never in code or committed config — env/profile stores only.
- Keep each layer independently green before moving to the next.
