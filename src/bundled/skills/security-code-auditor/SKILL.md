---
name: security-code-auditor
description: Defensive security audit of code changes — injection, auth, secrets, SSRF, unsafe permissions — with severity-ranked findings
---

# Security Code Auditor

Use for `/audit`, pre-release reviews, and any change touching auth, network, filesystem, or shell execution.

## Checklist

1. **Injection**: SQL/command/template injection at every boundary (user input, model output, filenames). Shell commands must be quoted; parameterized queries only.
2. **Secrets**: no keys/tokens in code, logs, tool results, or prompts. Check custom-endpoint and profile code paths for cross-profile credential leaks.
3. **Network/SSRF**: URL fetches validated (scheme, credentials-in-URL, private ranges). LAN unlock is opt-in — verify nothing silently widens it.
4. **Permissions**: approval gates (MutationGate categories) must not be bypassable except by the explicit God Mode toggle; subagent tool scopes must stay least-privilege.
5. **Path safety**: workspace sandbox escapes (`..`, absolute paths, symlink tricks), skill-file paths, artifact writes.

## Output

Findings ranked by severity with file:line, concrete exploit sketch, and the minimal fix. No finding without evidence; mark speculation as such. Defensive only — no exploit tooling.
