# TASTE — Evolving Coding Style and Architecture

Hermes Memory maintains this file for project coding style and architecture. Use `memory_add` in USER.md for operator preferences. This file is injected as a static prompt prefix and frozen per session.

## Language and Runtime

- Use strict TypeScript and ESM. Use `any` only when justified. Respect Pi types. The `JsonObject` types in pi-durable and pi-ai differ, so cast through `unknown` when needed.

## Architecture

- Extend or wrap existing primitives (Pi harness, MutationGate, EditsDoc) to avoid parallel implementations.
- Keep Sovereign features in separate settings and Pi hooks. Preserve upstream defaults until the corresponding toggle is enabled.
- Keep the bundle within the 3.10 MB Sovereign budget. Load large bootstrap assets on demand.

## Testing

- For each behavior change, add a unit test and run the relevant suites. `npm run build` must pass.
- Run phone smoke tests only at milestone gates.

## Communication

- Report each step concisely. Explicitly record any deviations from the blueprint and why.
