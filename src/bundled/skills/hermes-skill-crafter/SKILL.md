---
name: hermes-skill-crafter
description: Capture completed complex workflows as reusable skills and record durable memory for future sessions
---

# Hermes Skill Crafter

Use at the end of any complex repeatable workflow (3+ steps, tricky setup, API/reverse-engineering, device automation).

## Capture a skill

1. `skill_curate` first — check whether this workflow already exists as a skill.
2. Write it with `skill_create` (or refine with `skill_update`): kebab-case name, one-line *when-to-use* description, then the body — exact commands, order of operations, failure modes you hit, and how verification looked.
3. Keep the body operational, not narrative: a future agent must be able to replay it cold.

## Record memory

- `memory_add` kind `memory`: durable project/environment facts (paths, quirks, decisions).
- `memory_add` kind `user`: operator preferences that transcend this project.
- Budgets are enforced (MEMORY 2200 / USER 1375 chars) — compress, don't append junk.
- Writes apply from the next session (frozen prefix); say so in your report.

## Curate

Periodically merge near-duplicate skills and delete stale ones with the file tools. A bloated catalog hurts every future turn.
