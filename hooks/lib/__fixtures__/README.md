# Test fixtures — dynamic-config

`test-signing-key.pem` is an Ed25519 **test-only** private key generated for
this repo. It signs fixture manifests in `scripts/test-dynamic-config.js` so
the plugin's verify path can be exercised end-to-end without a live gateway.

Its public half is embedded as `EMBEDDED_PUBLIC_KEY_PEM` in
`hooks/lib/dynamic-config.cjs`. **Never use this key pair for anything but
local tests.** Production deployments must swap `EMBEDDED_PUBLIC_KEY_PEM` for
neXenio's real signing key's public half before pointing at a live gateway —
see "Swapping in the production public key" in
`docs/DYNAMIC-HOOKS-GATEWAY-SPEC.md`. The corresponding production private
key must never be committed to this repo or any client-facing artifact.
