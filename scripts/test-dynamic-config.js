#!/usr/bin/env node
'use strict';
// Fixture-based test suite for hooks/lib/dynamic-config.cjs.
//
// Spins up a local HTTP server that plays the role of the gateway's
// plugin-config endpoints (GET /plugin-config/manifest.json,
// GET /plugin-config/bundle/<sha>.json), signs fixture manifests with the
// TEST-ONLY private key in hooks/lib/__fixtures__/test-signing-key.pem
// (whose public half is embedded as EMBEDDED_PUBLIC_KEY_PEM in
// dynamic-config.cjs — see that file's header for the production-swap
// procedure), and exercises every accept/reject path end-to-end: real HTTP
// fetch, real Ed25519 verify, real sha256 pinning, real atomic cache swap.
//
// Usage: node scripts/test-dynamic-config.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');

const REPO_ROOT = path.join(__dirname, '..');
const DC_PATH = path.join(REPO_ROOT, 'hooks', 'lib', 'dynamic-config.cjs');
const PRIVATE_KEY_PEM = fs.readFileSync(
  path.join(REPO_ROOT, 'hooks', 'lib', '__fixtures__', 'test-signing-key.pem'),
  'utf8'
);

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   - ${name}`);
  } catch (err) {
    failed += 1;
    failures.push({ name, err });
    console.log(`FAIL - ${name}`);
    console.log(`       ${err.message}`);
  }
}

// ---- fixture helpers ------------------------------------------------------

// Mirrors dynamic-config.cjs's canonicalManifestPayload() exactly — the
// signer (here, a test stand-in for neXenio's gateway) must serialize the
// same field set in the same order for the signature to verify.
function canonicalManifestPayload(m) {
  return JSON.stringify({
    schemaVersion: m.schemaVersion,
    minBootstrapVersion: m.minBootstrapVersion,
    configVersion: m.configVersion,
    sha256: m.sha256,
    bundleUrl: m.bundleUrl,
    signingKeyId: m.signingKeyId,
  });
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function signManifest(fields, privateKeyPem) {
  const manifest = {
    schemaVersion: 1,
    minBootstrapVersion: fields.minBootstrapVersion || '1.0.0',
    configVersion: fields.configVersion,
    sha256: fields.sha256,
    bundleUrl: fields.bundleUrl,
    signingKeyId: fields.signingKeyId || 'test-key-1',
  };
  if (fields.badSignature) {
    manifest.signature = Buffer.alloc(64, 1).toString('base64'); // garbage, wrong length ok too
    return manifest;
  }
  const keyObj = crypto.createPrivateKey(privateKeyPem);
  const sig = crypto.sign(null, Buffer.from(canonicalManifestPayload(manifest), 'utf8'), keyObj);
  manifest.signature = sig.toString('base64');
  return manifest;
}

function freshDynamicConfig(homeDir, envOverrides) {
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir; // harmless on POSIX, correct on Windows
  for (const [k, v] of Object.entries(envOverrides || {})) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  delete require.cache[DC_PATH];
  // eslint-disable-next-line global-require, import/no-dynamic-require
  return require(DC_PATH);
}

function mkTmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bifrost-dc-test-'));
}

// ---- fake gateway server ---------------------------------------------------

const state = {
  manifestStatus: 200,
  manifestBody: '',
  bundles: new Map(), // pathname -> { status, body }
};

const server = http.createServer((req, res) => {
  if (req.url === '/plugin-config/manifest.json') {
    res.writeHead(state.manifestStatus, { 'Content-Type': 'application/json' });
    res.end(state.manifestBody);
    return;
  }
  const route = state.bundles.get(req.url);
  if (route) {
    res.writeHead(route.status, { 'Content-Type': 'application/json' });
    res.end(route.body);
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

function startServer() {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function setManifest(manifest) {
  state.manifestStatus = 200;
  state.manifestBody = JSON.stringify(manifest);
}

function setBundle(bundleUrl, bundleText, status) {
  state.bundles.set(bundleUrl, { status: status || 200, body: bundleText });
}

function publish({ configVersion, minBootstrapVersion, bundlePayload, signingOpts, wrongSha, missingBundleRoute }) {
  const bundleText = JSON.stringify(bundlePayload);
  const realSha = sha256Hex(bundleText);
  const sha256 = wrongSha ? '0'.repeat(64) : realSha;
  const bundleUrl = `/plugin-config/bundle/${realSha}.json`;
  const manifest = signManifest(
    Object.assign({ configVersion, minBootstrapVersion, sha256, bundleUrl }, signingOpts || {}),
    PRIVATE_KEY_PEM
  );
  setManifest(manifest);
  if (!missingBundleRoute) setBundle(bundleUrl, bundleText);
  return { manifest, bundleText, realSha };
}

// ---- tests ------------------------------------------------------------------

async function main() {
  const port = await startServer();
  const bifrostUrl = `http://127.0.0.1:${port}/mcp`;
  const baseEnv = { BIFROST_URL: bifrostUrl, BIFROST_VK: 'test-vk', BIFROST_DYNAMIC_CONFIG: undefined, BIFROST_CONFIG_URL: undefined };

  const goodBundle = {
    schemaVersion: 1,
    taskVerbRegex: '\\b(fix|test)\\b',
    kbWing: 'test-wing',
    memory: { maxFacts: 3, snippetLen: 50, injectBudget: 500, minSim: 0.5 },
    featureFlags: { memoryInject: true, skillsInject: false, kbInject: true },
  };

  await test('valid bundle accepted + applied', async () => {
    const home = mkTmpHome();
    const dc = freshDynamicConfig(home, baseEnv);
    publish({ configVersion: '2026-07-09.1', bundlePayload: goodBundle });
    const result = await dc.fetchAndRefreshConfig(5000);
    assert.strictEqual(result.ok, true, `expected ok, got ${JSON.stringify(result)}`);
    const active = dc.readActiveBundle();
    assert.ok(active, 'expected an active bundle after apply');
    assert.deepStrictEqual(active.bundle, goodBundle);
    assert.strictEqual(active.manifest.configVersion, '2026-07-09.1');
  });

  await test('bad signature rejected -> last-known-good kept', async () => {
    const home = mkTmpHome();
    const dc = freshDynamicConfig(home, baseEnv);
    publish({ configVersion: '2026-07-09.1', bundlePayload: goodBundle });
    const seed = await dc.fetchAndRefreshConfig(5000);
    assert.strictEqual(seed.ok, true, 'seed fetch should succeed');

    const tamperedBundle = Object.assign({}, goodBundle, { kbWing: 'evil-wing' });
    publish({ configVersion: '2026-07-09.2', bundlePayload: tamperedBundle, signingOpts: { badSignature: true } });
    const result = await dc.fetchAndRefreshConfig(5000);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'manifest-signature-invalid');

    const active = dc.readActiveBundle();
    assert.deepStrictEqual(active.bundle, goodBundle, 'active bundle must remain the last-known-good one');
    const lastError = dc.readLastError();
    assert.strictEqual(lastError.reason, 'manifest-signature-invalid');
  });

  await test('sha256 mismatch rejected', async () => {
    const home = mkTmpHome();
    const dc = freshDynamicConfig(home, baseEnv);
    publish({ configVersion: '2026-07-09.1', bundlePayload: goodBundle });
    await dc.fetchAndRefreshConfig(5000);

    const otherBundle = Object.assign({}, goodBundle, { kbWing: 'other-wing' });
    publish({ configVersion: '2026-07-09.2', bundlePayload: otherBundle, wrongSha: true });
    const result = await dc.fetchAndRefreshConfig(5000);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'bundle-sha-mismatch');

    const active = dc.readActiveBundle();
    assert.deepStrictEqual(active.bundle, goodBundle, 'active bundle must remain the last-known-good one');
  });

  await test('downgraded configVersion rejected', async () => {
    const home = mkTmpHome();
    const dc = freshDynamicConfig(home, baseEnv);
    publish({ configVersion: '2026-07-09.5', bundlePayload: goodBundle });
    await dc.fetchAndRefreshConfig(5000);

    const olderBundle = Object.assign({}, goodBundle, { kbWing: 'stale-wing' });
    publish({ configVersion: '2026-07-09.2', bundlePayload: olderBundle });
    const result = await dc.fetchAndRefreshConfig(5000);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'configVersion-downgrade');

    const active = dc.readActiveBundle();
    assert.strictEqual(active.manifest.configVersion, '2026-07-09.5', 'must keep the newer cached version');
  });

  await test('minBootstrapVersion too high -> bundle ignored', async () => {
    const home = mkTmpHome();
    const dc = freshDynamicConfig(home, baseEnv);
    publish({ configVersion: '2026-07-09.1', minBootstrapVersion: '99.0.0', bundlePayload: goodBundle });
    const result = await dc.fetchAndRefreshConfig(5000);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'minBootstrapVersion-too-high');
    assert.strictEqual(dc.readActiveBundle(), null, 'nothing should ever become active');
  });

  await test('kill switch (BIFROST_DYNAMIC_CONFIG=0) disables fetch + consumption', async () => {
    const home = mkTmpHome();
    let dc = freshDynamicConfig(home, baseEnv);
    publish({ configVersion: '2026-07-09.1', bundlePayload: goodBundle });
    const seed = await dc.fetchAndRefreshConfig(5000);
    assert.strictEqual(seed.ok, true);
    assert.ok(dc.readActiveBundle(), 'sanity: cache seeded while enabled');

    dc = freshDynamicConfig(home, Object.assign({}, baseEnv, { BIFROST_DYNAMIC_CONFIG: '0' }));
    const result = await dc.fetchAndRefreshConfig(5000);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'disabled');
    assert.strictEqual(dc.readActiveBundle(), null, 'consumption must also be disabled, not just fetch');
  });

  await test('env var wins over fetched value', async () => {
    const home = mkTmpHome();
    const dc = freshDynamicConfig(home, Object.assign({}, baseEnv, { BIFROST_MEMORY_MAX_FACTS: '9' }));
    const resolved = dc.resolveTunable('BIFROST_MEMORY_MAX_FACTS', 3, 6, (v) => parseInt(v, 10));
    assert.strictEqual(resolved, 9, 'env var (9) must win over fetched (3) and builtin (6)');
  });

  await test('no config present -> built-in defaults', async () => {
    const home = mkTmpHome();
    const dc = freshDynamicConfig(home, Object.assign({}, baseEnv, { BIFROST_MEMORY_MAX_FACTS: undefined }));
    assert.strictEqual(dc.readActiveBundle(), null, 'no bundle has ever been fetched in this fresh cache dir');
    const resolved = dc.resolveTunable('BIFROST_MEMORY_MAX_FACTS', undefined, 6, (v) => parseInt(v, 10));
    assert.strictEqual(resolved, 6, 'must fall back to the built-in default');
    const flag = dc.resolveFlag('BIFROST_MEMORY_INJECT', undefined, true);
    assert.strictEqual(flag, true, 'feature flags must fall back to the built-in default (enabled)');
  });

  server.close();

  console.log('');
  console.log(`${passed} passed, ${failed} failed`);
  if (failed > 0) {
    for (const f of failures) {
      console.log(`\n--- ${f.name} ---`);
      console.log(f.err.stack || f.err);
    }
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
