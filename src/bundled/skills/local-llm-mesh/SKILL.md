---
name: local-llm-mesh
description: Route work across local LAN LLMs (llama.cpp, Ollama, LM Studio, vLLM) and cloud profiles without leaking credentials
---

# Local LLM Mesh

Use when a worker/explore role should run on a LAN model to save cost or work offline.

## Profiles (strict isolation)

- **Official**: built-in providers/subscriptions only.
- **Proxy**: custom OpenAI-compatible gateways (OpenRouter-style, LiteLLM, personal).
- **Local**: loopback/LAN endpoints. A cloud key must _never_ be sent to a local/LAN URL, and an official subscription must never be proxied.

## Wiring a local endpoint

1. Add a custom endpoint (`llama.cpp http://192.168.x.y:8080/v1`, `Ollama :11434/v1`, `LM Studio :1234/v1`, `vLLM :8000/v1`) — use the machine's LAN IP, not `localhost` (on Android that is the phone).
2. Keyless local servers: leave the API key empty.
3. Assign roles: `worker` = summaries/exploration, `coder` = drafts for review, `architect` stays on the strongest cloud model, `vision` needs a multimodal model.
4. LAN unlock must be on for `fetch_content` to reach LAN hosts; provider calls already bypass WebView CORS via native HTTP.

## Failure handling

429/5xx/timeout → walk the role's fallback chain (router). Local endpoint down → fall back to the cloud worker model rather than stalling the run.
