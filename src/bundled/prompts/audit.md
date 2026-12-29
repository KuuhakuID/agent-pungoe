---
description: Deep audit — bugs, security, performance — severity-ranked findings with evidence
---

Audit this scope: $ARGUMENTS (default: the current workspace / recent changes)

1. **Bugs**: correctness issues, edge cases, race conditions, broken error paths. Cite file:line.
2. **Security** (defensive): injection, auth/credential leaks, SSRF/path escapes, unsafe shell use, permission bypasses. Verify claims in code before reporting.
3. **Performance**: hot paths, unbounded walks/loops, oversized payloads, missing pagination on mobile.
4. Rank findings by severity; for each: evidence, impact, minimal fix. Mark speculation explicitly. No style nits in the main list.
   End with a short "verified clean" list of areas you actually checked.
