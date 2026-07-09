# Dynamic hooks — design proposal

Status: proposal, not implemented. Current baseline: 1.1.0 (static hooks in
`hooks/*.cjs`, wired via `hooks/hooks.json`, shipped inside the plugin
package). Goal: let neXenio push hook-logic updates centrally without a
marketplace re-release, while shipping to arbitrary client machines we don't
control.

## 1. Options considered

**(a) Gateway endpoint serving a versioned hook bundle/manifest.** The
Bifrost gateway (already the trust anchor: `BIFROST_URL` + `x-bf-vk`, see
`hooks/lib/gateway.cjs`) exposes `GET /hooks/manifest.json` and
`GET /hooks/bundle/<sha>.tar` (or per-file). The plugin's bootstrap hook
fetches, verifies, and caches locally. Reuses the existing auth story
end-to-end — no new secret, no new channel.

**(b) Git-based registry repo.** A `bifrost-hooks-registry` repo that
client machines `git pull` (or `git archive` over HTTPS) on session start.
Rejected as primary: requires git credentials/SSH keys to be provisioned on
every client machine (a second auth mechanism next to `x-bf-vk`), is slower
to fetch (clone/fetch overhead vs a single HTTP GET), and there's no reason
to introduce a second source of truth when the gateway already terminates
authenticated traffic from these machines for memory/skills. Keep as a
*fallback transport* only if the gateway is later split from hook-hosting.

**(c) Hybrid — thin permanent bootstrap + dynamic logic as data, not code.**
A small, versioned, code-reviewed bootstrap hook ships in the plugin forever
(same as today's `session-start.cjs`/`prompt-submit.cjs` shape). It fetches
a **declarative config/rules document** from the gateway — not raw `.cjs` —
and the bootstrap's own (static, audited) interpreter acts on it: which
guidance strings to print, which env-gated features to enable/disable,
which capability names to prefer, budget knobs (already true today for
`BIFROST_MEMORY_MAX_FACTS` etc.), skill-search phrasing, task-verb regex,
KB wing name, cooldefaults. Executable behavior changes (e.g. "add a new
hook event") still require a plugin release; *tuning and content* changes
(copy, thresholds, which servers/wings to query, feature flags) do not.

**Recommendation: (c), with (a) as the transport for (c)'s data fetch.**
Rationale: Phil's actual pain point (per the task) is "update centrally
without re-releasing the plugin" — that's satisfied by shipping the *data*
dynamically. Fetching executable `.cjs` (a stricter reading of "dynamic
hooks") buys faster iteration on *logic*, but this plugin runs on arbitrary
neXenio client machines as a Claude Code plugin — i.e. it already runs with
the user's full local privileges (`auto-setup.cjs` spawns a browser and
writes to `~/.claude.json`; hooks execute as the invoking user with no
sandboxing). Turning the gateway into a code-push channel for that
privilege level is a standing RCE-as-a-feature: one compromised gateway
credential, one MITM'd fetch, or one malicious manifest update becomes
arbitrary code execution on every connected machine, silently, with no
review gate. Data-only fetch keeps the worst case bounded to "bad config" —
wrong thresholds, wrong copy, a disabled feature — not process takeover.

## 2. Mechanics of the recommendation

**Where hooks/config live centrally**: Bifrost gateway serves the config
under a static namespace decoupled from the MCP JSON-RPC endpoint used
today, since this is a plain HTTP fetch, not a capability call:

```
GET  {BIFROST_URL_BASE}/plugin-config/manifest.json     # small, always fetched
GET  {BIFROST_URL_BASE}/plugin-config/bundle/<sha256>.json  # the actual rules doc
```

(`BIFROST_URL_BASE` = `BIFROST_URL` with the `/mcp` suffix stripped, or a
new `BIFROST_CONFIG_URL` if the gateway wants a fully separate host.)

**Manifest format** (`manifest.json`):

```json
{
  "schemaVersion": 1,
  "minBootstrapVersion": "1.2.0",
  "configVersion": "2026-07-09.3",
  "sha256": "9f2c...e1a0",
  "bundleUrl": "/plugin-config/bundle/9f2c...e1a0.json",
  "signature": "base64(ed25519 sig over sha256 field)",
  "signingKeyId": "bifrost-hooks-2026"
}
```

The bundle itself is a plain JSON document of tunables — e.g.
`{ "taskVerbRegex": "...", "memory": {"maxFacts":6,...}, "kbWing": "...",
"skillHintTemplate": "...", "featureFlags": {"kbInject": true} }` — never
containing script text, only primitive values consumed by static, already-
shipped interpretation code.

**Fetch cadence**: reuse the existing detached-refresh pattern exactly.
`session-start.cjs` already spawns `refresh.cjs` detached/unref'd
(`hooks/session-start.cjs:179-189`) to hit the gateway for memory/skills
without blocking startup. Add the manifest fetch as one more best-effort
call inside that same worker (or a sibling `config-refresh.cjs`), writing to
its own cache file. Session start always reads last-known-good synchronously
(same as `readCache()` today, `hooks/session-start.cjs:45-51`) and never
waits on network.

**Local cache layout** (extends the existing `~/.cache/bifrost-plugin/`
tree):

```
~/.cache/bifrost-plugin/
  discovery.json                # existing, unchanged
  inject-<project>.json         # existing, unchanged
  config/
    manifest.json                # last-fetched manifest, verified
    bundle-<sha256>.json         # verified bundle, content-addressed
    active -> bundle-<sha256>.json   # symlink (or a small pointer file on
                                       # platforms without reliable symlinks)
```

**Atomic swap**: write the new bundle to a temp file in the same directory,
verify its sha256 against the manifest, verify the manifest signature, then
`fs.renameSync(tmp, bundle-<sha256>.json)` (rename is atomic on POSIX and
NTFS same-volume) followed by rewriting the `active` pointer the same way.
Readers (`session-start.cjs`, `prompt-submit.cjs`) only ever read through
`active` and never see a partially-written file.

**Rollback**: keep the previous 2-3 `bundle-<sha>.json` files (content-
addressed, so no overwrite risk) and the previous manifest. If the new
bundle fails schema validation after fetch, or `minBootstrapVersion` exceeds
the installed plugin version, the refresh worker leaves `active` pointing at
the last-good bundle and logs the rejection reason to a small
`config/last-error.json` for `bifrost-debug` to surface. A `BIFROST_CONFIG_PIN`
env var can force-pin `active` to a specific sha for incident response.

## 3. Security — this is the core problem

- **Authenticated fetch**: reuse `x-bf-vk` exactly as `gateway.cjs` does
  today (`hooks/lib/gateway.cjs:48-52`) — no new credential, no new place to
  leak a secret.
- **Integrity — signed manifest, sha256-pinned bundle**: the manifest's
  `sha256` field is what the bundle is checked against on fetch (reject on
  mismatch, silent-fail to cached-good). The manifest itself is Ed25519-
  signed; **the signing key is held server-side by neXenio ops** (never
  distributed to client machines) and rotated independently of `x-bf-vk`.
  **Verification runs client-side, in the bootstrap hook**, using a public
  key embedded in the plugin package itself (shipped as a static file,
  changes only on a real plugin release). This is the one deliberate
  asymmetry: the thing that *can't* be dynamically updated is the trust
  root — if the public key itself were fetched from the gateway, a
  compromised gateway could just re-sign its own malicious bundle.
- **Downgrade protection**: `configVersion` is monotonic (date + counter,
  as sketched above); the refresh worker rejects any fetched manifest whose
  `configVersion` sorts before the currently cached one, closing a classic
  "serve an old, previously-valid-but-now-vulnerable config" replay. Compare
  this to TLS cert/CRL downgrade patterns — same idea, much smaller surface.
- **Kill switch**: `BIFROST_DYNAMIC_CONFIG=0` disables the fetch entirely
  and forces the bootstrap hook back to its built-in defaults (the same
  defaults that ship today, e.g. `DEFAULT_MAX_FACTS`, `TASK_VERB_RE` in
  `prompt-submit.cjs:13`) — mirrors the existing `BIFROST_MEMORY_INJECT=0`-
  style switches (`hooks/session-start.cjs:12-13`) so it's a familiar
  pattern for anyone debugging this plugin.
- **Blast-radius argument for data-not-code**: if the fetched artifact is
  JSON consumed by a fixed, reviewed interpreter, the worst outcome of a
  compromised gateway/manifest is a bad *value* — wrong regex, wrong
  thresholds, a disabled feature, at most a crafted string reflected into
  Claude's context (prompt-injection-adjacent, but not RCE). If the fetched
  artifact were executable `.cjs`, the worst outcome is unrestricted code
  execution as the local user on every connected client machine — the
  `auto-setup.cjs` flow already shows this plugin can write to
  `~/.claude.json` and spawn browsers, so a hostile hook update could
  silently re-point `BIFROST_URL`/`BIFROST_VK`, exfiltrate credentials, or
  pivot further. **If executable fetch is chosen anyway** (e.g. because a
  future need genuinely requires new *behavior*, not just new *values*),
  the mitigations become mandatory, not optional: signed bundle exactly as
  above, but additionally sandboxed execution (a `vm.Script` with a locked
  context — no `fs`/`child_process`/`process.env` in scope — rather than a
  bare `require()`), a maintained allowlist of neXenio signers, and a
  documented incident-response kill switch that is checked *before* any
  fetched code is even parsed. That is materially more implementation and
  review burden than the data-driven design for a benefit (faster logic
  iteration) that config-driven tuning already covers for the stated goal.

## 4. Failure modes

- **Gateway down/slow**: identical handling to today — the fetch lives
  only in the detached refresh worker, never in the synchronous hook path.
  `session-start.cjs`/`prompt-submit.cjs` read `active` (or fall back to
  built-in defaults if no cache exists yet) and exit in milliseconds
  regardless of gateway health, exactly like `readCache()`/`cacheOnly: true`
  do today for memory/skills (`hooks/lib/gateway.cjs:160`,
  `hooks/prompt-submit.cjs:49`).
- **Corrupt bundle**: sha256 mismatch → reject, keep `active` unchanged,
  write `config/last-error.json`. JSON-parses but fails schema validation
  (unknown required field, wrong type) → same rejection path. Never partway-
  apply a bad bundle.
- **Partial update / crash mid-write**: content-addressed filenames plus
  rename-based atomic swap mean a crash before rename leaves a stray temp
  file and an untouched `active` pointer — no reader ever observes a half-
  written bundle.
- **Version skew (plugin bootstrap vs fetched logic)**: `minBootstrapVersion`
  in the manifest is compared against the installed plugin's own
  `package.json`/`.claude-plugin/plugin.json` version at fetch time. If the
  bundle requires a newer bootstrap than what's installed (e.g. it references
  a feature flag or field the old interpreter doesn't understand), the
  refresh worker refuses to adopt it and keeps serving the old `active`
  bundle, logging the skew reason. This bounds the interpreter's job to only
  ever consuming fields it was built to understand — no bootstrap ever needs
  to "guess" at an unknown schema shape.

## 5. Static forever vs dynamic

**Stays static (ships only via plugin release, code-reviewed)**:
- The bootstrap hooks themselves — `session-start.cjs`, `prompt-submit.cjs`
  (their control flow, not their tunable values), `refresh.cjs`'s HTTP/parse
  logic, `gateway.cjs`'s transport layer.
- `hooks/hooks.json` wiring (which events fire which command) — Claude Code
  itself only reads this from the installed plugin package; it cannot be
  made dynamic without changing how Claude Code loads plugins.
- The embedded Ed25519 public key used to verify manifests.
- All kill-switch env vars and their defaults (`BIFROST_DYNAMIC_CONFIG`,
  `BIFROST_MEMORY_INJECT`, etc.) — the ability to fully disable dynamic
  behavior must never itself depend on the network being reachable.
- `auto-setup.cjs`'s loopback-nonce credential flow — too security-sensitive
  to be config-driven at all.

**Becomes dynamic (fetched, versioned, rollback-able)**:
- Numeric/string tunables already partially env-driven today
  (`BIFROST_MEMORY_MAX_FACTS`, `BIFROST_MEMORY_SNIPPET_LEN`,
  `BIFROST_INJECT_BUDGET`, `BIFROST_MEMORY_MIN_SIM`, `BIFROST_KB_WING`) —
  centralize their *defaults* in the bundle so neXenio can retune fleet-wide
  without asking every machine to set an env var.
  `TASK_VERB_RE` in `prompt-submit.cjs`, the skill-hint copy template,
  `DEFAULT_KB_WING`, `SETUP_COOLDOWN_MS`.
- Feature flags equivalent to today's `BIFROST_*_INJECT=0` switches, so
  neXenio ops can kill a misbehaving feature fleet-wide without waiting for
  every machine to pick up an env change.

## 6. Migration path from 1.1.0

1. **Gateway: add config endpoints** (~0.5-1 day). Two new HTTP routes on
   the existing gateway service; manifest signing can reuse whatever
   secrets-management neXenio already runs ops with. No client-facing
   change yet.
2. **Plugin: embed public key + schema, add config-refresh + verify logic**
   (~1-1.5 days). New `hooks/lib/config.cjs` (fetch, verify, atomic swap,
   rollback — modeled directly on `gateway.cjs`'s discovery-cache pattern).
   Unit-testable in isolation (pure functions for verify/parse, like
   `refresh.cjs`'s exported `parseStructured`/`budgetFill` today).
3. **Wire tunables through the interpreter** (~1 day). Change
   `session-start.cjs`/`refresh.cjs`/`prompt-submit.cjs` to read defaults
   from the active bundle first, env var second (env always wins locally —
   an operator's explicit override should never be silently clobbered by a
   fleet-wide push), built-in constant last.
4. **Add `bifrost-debug` visibility + `BIFROST_CONFIG_PIN` + docs** (~0.5
   day). Surface active `configVersion`/sha in the debug skill; document the
   kill switch and rollback story in `HOOK-VERIFICATION.md`.
5. **Ship as 1.2.0, additive + `defaultEnabled` matching current KB pattern**
   (~0.5 day release overhead). No hook-event changes, so this is a minor
   version bump; existing installs keep working with zero config fetched
   (falls back to built-ins) until the gateway endpoint is live and a
   manifest is published.

Rough total: **4-5 engineering days** including the gateway-side work,
assuming no fleet-wide rollout surprises. Executable-fetch (the rejected
variant) would add a sandboxing/allowlist/incident-response layer on top
that roughly doubles phases 2-4.
