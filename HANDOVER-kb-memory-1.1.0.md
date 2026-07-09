# Handover — bifrost-plugin 1.1.0 (KB + memory auto-injection)

Prepared 2026-07-09 for the agent picking up the plugin work. Scope: **prepare + commit locally only. Do NOT push, tag, or publish to the marketplace** — that is a human step (Phil), GitHub neXenio.

## Goal
Ship knowledgebase + memory auto-injection in the plugin and bump `1.0.1 → 1.1.0`. Agents on the fleet reach memory/KB through the bifrost gateway; the plugin injects cached recall at session start so every session opens with relevant context.

## Current state (uncommitted working tree)
```
 M .claude-plugin/plugin.json     # removed  "mcpServers": "./.mcp.json"  — INTENTIONAL (Phil). Do NOT re-add.
 M hooks/session-start.cjs        # emits skills + memory from a per-project cache
?? hooks/auto-setup.cjs           # new, untracked (one-command onboarding); review + land it
```
- `hooks/session-start.cjs`: reads a per-project cache `~/.cache/bifrost-plugin/inject-<key>.json`, then `emitSkills(cache)` + `emitMemory(cache)`. Fires `refresh.cjs` in the background to reseed. First session has no cache → sections omitted, cache seeded for next time.
- `hooks/refresh.cjs`: detached background worker; writes `{at, skills:{...}, memory:{...}}` to the cache. Silent-fail, always exits 0.

## The gap to close
There is **no KB path yet** — neither a producer nor an emitter:
1. `refresh.cjs` writes `skills` and `memory` but **never a `kb` section** → `cache.kb` is always absent.
2. `session-start.cjs` has `emitSkills` + `emitMemory` but **no `emitKb`**.

So KB recall is entirely unwired. Both halves need adding.

## Design constraints (settled with Phil)
- **KB is retrieved via luca-memory ONLY — there is no separate kb-mcp, ever.** So the plugin's "KB injection" is just a `memory_search` against the KB wing/scope (`wing=luca-knowledgebase`) through the gateway, cached exactly like `memory`. Do not build or call a kb server.
- Access to the gateway uses `BIFROST_URL` + `x-bf-vk: BIFROST_VK` (already in `.mcp.json`). For any host access needed, use **ssh or zrok — NOT Tailscale** (Phil: Tailscale not needed).
- Additive, `defaultEnabled: false` (safe rollout).

## Tasks
1. **Producer**: extend `hooks/refresh.cjs` to also query the KB wing (`memory_search`, `wing=luca-knowledgebase`, small top-k) and write a `kb:{server, facts[]}` section into the cache alongside `memory`.
2. **Emitter**: add `emitKb(cache)` in `hooks/session-start.cjs` mirroring `emitMemory` (guarded, try/catch, omit if absent). Wire it into the emit block (currently lines ~148-149).
3. **Config + docs**: introduce the KB wing/query knob (e.g. `BIFROST_KB_PATH` or a wing constant) and document it in the plugin README / commands.
4. **auto-setup.cjs**: review the untracked one-command onboarding hook; land it cleanly.
5. **Version**: bump `1.0.1 → 1.1.0` in `.claude-plugin/plugin.json` and the marketplace manifest.
6. **Commit locally** with a clear message. **Stop there** — do not push/tag/publish.

## Gotchas
- `plugin.json` `mcpServers` line removal is **intentional** — leave it out; re-adding breaks the intended wiring.
- `refresh.cjs` is a detached, silent-fail worker (exits 0 always) — keep that contract; a thrown error must never delay or break startup.
- **No `v1.0.1` git tag exists** — the human doing the release cuts the first tag.
- Depends on the shared tier actually serving the KB wing. That comes from the separate luca-memory KB-combine work (`COMBINE-DEPLOY-PLAN`), which is **not yet executed**. The plugin can be prepared independently, but end-to-end KB recall only lights up once the KB is ingested on the shared tier.

## Human-run rollout (after this handover's work + review)
```
# from bifrost-plugin, after committing 1.1.0:
git push origin <branch>
git tag v1.1.0 && git push origin v1.1.0
# then the GitHub neXenio marketplace update (defaultEnabled:false)
```
