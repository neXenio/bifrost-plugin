'use strict';
// Dynamic plugin-config fetch/verify/cache library. See
// docs/DYNAMIC-HOOKS-DESIGN.md for the full design + threat model this
// implements (hybrid, data-only: option (c) in that doc).
//
// Data flow: GET manifest.json (Ed25519-signed) -> verify signature with the
// EMBEDDED_PUBLIC_KEY_PEM below -> reject configVersion downgrades -> reject
// if minBootstrapVersion exceeds the installed plugin version -> GET the
// bundle named in the manifest -> verify its sha256 against the manifest ->
// validate its schema (known fields typed, unknown fields ignored) -> atomic
// rename-swap into ~/.cache/bifrost-plugin/config/. Any failure at any step
// leaves the previous last-known-good bundle active and writes
// config/last-error.json. NOTHING here ever executes fetched content — every
// field is a primitive (string/number/boolean) consumed by static,
// already-shipped interpretation code in session-start.cjs/refresh.cjs/
// prompt-submit.cjs. No require(), no vm, no eval, no Function() of any
// fetched text.
//
// Kill switch: BIFROST_DYNAMIC_CONFIG=0 disables fetch AND consumption
// entirely — isDynamicConfigEnabled() gates fetchAndRefreshConfig(), and
// callers must check it before calling readActiveBundle() for tunable
// resolution (see resolveTunable()/resolveFlag() below, and their use in
// session-start.cjs/refresh.cjs/prompt-submit.cjs).
//
// SECURITY — embedded public key: the constant below is a TEST keypair
// generated for this repo (private half lives only in
// hooks/lib/__fixtures__/test-signing-key.pem, used by
// scripts/test-dynamic-config.js to sign fixture bundles). neXenio ops must
// swap EMBEDDED_PUBLIC_KEY_PEM for the real production Ed25519 public key
// before cutting a release that points at a live gateway — see "Swapping in
// the production public key" in docs/DYNAMIC-HOOKS-GATEWAY-SPEC.md. The
// signing private key must never be embedded in the plugin or committed
// anywhere near production key material; it is held server-side by neXenio
// ops only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const { URL } = require('url');
const gw = require('./gateway.cjs');

// TEST KEY — swap for the production pubkey at release time (see file header).
const EMBEDDED_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAF8l1SiLnQn6dwvmb1QnI/3Be3FlNZgS6yqVKYNMQcnQ=
-----END PUBLIC KEY-----
`;

const CACHE_ROOT = path.join(os.homedir(), '.cache', 'bifrost-plugin');
const CONFIG_DIR = path.join(CACHE_ROOT, 'config');
const MANIFEST_FILE = path.join(CONFIG_DIR, 'manifest.json');
const ACTIVE_POINTER = path.join(CONFIG_DIR, 'active.json');
const LAST_ERROR_FILE = path.join(CONFIG_DIR, 'last-error.json');
const KEEP_BUNDLES = 3; // active + up to 2 previous, for rollback

function isDynamicConfigEnabled() {
  return process.env.BIFROST_DYNAMIC_CONFIG !== '0';
}

// ---- HTTP GET (plain fetch, not the MCP JSON-RPC endpoint gateway.cjs uses)

function httpGet(urlStr, headers, timeoutMs) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(urlStr); } catch (_) { return resolve(null); }
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: u.pathname + u.search,
        method: 'GET',
        headers,
      },
      (resp) => {
        let d = '';
        resp.on('data', (c) => (d += c));
        resp.on('end', () => resolve({ status: resp.statusCode, body: d }));
      }
    );
    req.on('error', () => resolve(null));
    req.setTimeout(timeoutMs || 5000, () => { req.destroy(); resolve(null); });
    req.end();
  });
}

// Base URL for the plugin-config namespace: BIFROST_CONFIG_URL if set
// (fully separate host), else BIFROST_URL with a trailing /mcp stripped.
function configBaseUrl() {
  const override = (process.env.BIFROST_CONFIG_URL || '').trim();
  if (override) return override.replace(/\/+$/, '');
  const { url } = gw.env();
  if (!url) return '';
  return url.replace(/\/mcp\/?$/, '').replace(/\/+$/, '');
}

// ---- sha256 / signature verification

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Deterministic byte payload the manifest signature covers — every field
// that matters for trust decisions (not just the sha256 pin), so a
// compromised transport can't mix-and-match a validly-signed sha256 with a
// tampered configVersion/minBootstrapVersion.
function canonicalManifestPayload(manifest) {
  const fields = {
    schemaVersion: manifest.schemaVersion,
    minBootstrapVersion: manifest.minBootstrapVersion,
    configVersion: manifest.configVersion,
    sha256: manifest.sha256,
    bundleUrl: manifest.bundleUrl,
    signingKeyId: manifest.signingKeyId,
  };
  return JSON.stringify(fields);
}

function verifyManifestSignature(manifest, publicKeyPem) {
  try {
    if (!manifest || typeof manifest.signature !== 'string') return false;
    const sigBuf = Buffer.from(manifest.signature, 'base64');
    const payload = Buffer.from(canonicalManifestPayload(manifest), 'utf8');
    const keyObj = crypto.createPublicKey(publicKeyPem);
    return crypto.verify(null, payload, keyObj, sigBuf);
  } catch (_) { return false; }
}

// ---- version comparisons

function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''));
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

// Returns negative/0/positive, or null if either version is unparseable.
function compareVersions(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

// True if `installed` is older than `minRequired` — or if either is
// unparseable (fail closed: an unverifiable compat claim is treated as
// incompatible, not silently accepted).
function isBootstrapTooOld(minRequired, installed) {
  const cmp = compareVersions(installed, minRequired);
  if (cmp === null) return true;
  return cmp < 0;
}

function getInstalledVersion() {
  try {
    const p = path.join(__dirname, '..', '..', '.claude-plugin', 'plugin.json');
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    return j.version || '0.0.0';
  } catch (_) { return '0.0.0'; }
}

// configVersion is "<date>.<counter>", e.g. "2026-07-09.3".
function parseConfigVersion(v) {
  const m = /^(\d{4}-\d{2}-\d{2})\.(\d+)$/.exec(String(v || ''));
  if (!m) return null;
  return { date: m[1], counter: Number(m[2]) };
}

// True if newV is not newer than oldV (reject fetch). No prior cached
// version (oldV falsy) always accepts. An unparseable *new* version is
// treated as a downgrade (fail closed). An unparseable *cached* version
// can't be compared against, so the new one is accepted.
function isDowngrade(newV, oldV) {
  if (!oldV) return false;
  const pn = parseConfigVersion(newV);
  const po = parseConfigVersion(oldV);
  if (!pn) return true;
  if (!po) return false;
  if (pn.date !== po.date) return pn.date < po.date;
  return pn.counter < po.counter;
}

// ---- bundle schema (data-only: every leaf is a primitive; unknown keys at
// any level are silently ignored, never rejected — that's what lets
// neXenio add new tunables without every installed bootstrap needing to
// understand them yet).

const BUNDLE_SCHEMA = {
  taskVerbRegex: 'string',
  kbWing: 'string',
  kbQuery: 'string',
  skillHintTemplate: 'string',
  setupCooldownMs: 'number',
  memory: {
    maxFacts: 'number',
    snippetLen: 'number',
    injectBudget: 'number',
    minSim: 'number',
    fast: 'boolean',
  },
  featureFlags: {
    memoryInject: 'boolean',
    skillsInject: 'boolean',
    kbInject: 'boolean',
  },
};

function typeOf(v) {
  if (Array.isArray(v)) return 'array';
  if (v === null) return 'null';
  return typeof v;
}

function checkSchemaLevel(obj, schema, prefix, errors) {
  for (const key of Object.keys(schema)) {
    if (!(key in obj)) continue; // every field optional; missing is fine
    const expected = schema[key];
    const val = obj[key];
    if (typeof expected === 'string') {
      if (typeOf(val) !== expected) {
        errors.push(`${prefix}${key}: expected ${expected}, got ${typeOf(val)}`);
      }
    } else {
      if (val === null || typeof val !== 'object' || Array.isArray(val)) {
        errors.push(`${prefix}${key}: expected object`);
      } else {
        checkSchemaLevel(val, expected, `${prefix}${key}.`, errors);
      }
    }
  }
}

function validateBundleSchema(bundle) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    return { ok: false, errors: ['bundle is not an object'] };
  }
  const errors = [];
  checkSchemaLevel(bundle, BUNDLE_SCHEMA, '', errors);
  return { ok: errors.length === 0, errors };
}

// ---- cache: content-addressed bundles + atomic active pointer

function bundleFile(sha) {
  return path.join(CONFIG_DIR, `bundle-${sha}.json`);
}

function atomicWrite(destPath, content) {
  const tmp = `${destPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, destPath);
}

function readActivePointer() {
  try {
    const p = JSON.parse(fs.readFileSync(ACTIVE_POINTER, 'utf8'));
    return (p && typeof p.sha256 === 'string') ? p.sha256 : null;
  } catch (_) { return null; }
}

function readCachedManifest() {
  try { return JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8')); } catch (_) { return null; }
}

// Sync, disk-only read of the last-known-good bundle. Safe to call from the
// synchronous hook path (session-start.cjs, prompt-submit.cjs) — never
// touches the network. Returns null if disabled, absent, or corrupt.
function readActiveBundle() {
  if (!isDynamicConfigEnabled()) return null;
  const sha = readActivePointer();
  if (!sha) return null;
  try {
    const bundle = JSON.parse(fs.readFileSync(bundleFile(sha), 'utf8'));
    return { bundle, manifest: readCachedManifest(), sha256: sha };
  } catch (_) { return null; }
}

function writeLastError(reason, extra) {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    atomicWrite(LAST_ERROR_FILE, JSON.stringify(Object.assign({ at: Date.now(), reason }, extra || {})));
  } catch (_) {}
}

function readLastError() {
  try { return JSON.parse(fs.readFileSync(LAST_ERROR_FILE, 'utf8')); } catch (_) { return null; }
}

function pruneOldBundles(keepSha) {
  try {
    const files = fs.readdirSync(CONFIG_DIR).filter((f) => /^bundle-[0-9a-f]{64}\.json$/.test(f));
    const others = files
      .filter((f) => f !== `bundle-${keepSha}.json`)
      .map((f) => ({ f, mtime: fs.statSync(path.join(CONFIG_DIR, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const { f } of others.slice(KEEP_BUNDLES - 1)) {
      try { fs.unlinkSync(path.join(CONFIG_DIR, f)); } catch (_) {}
    }
  } catch (_) {}
}

// Atomic content-addressed write + active-pointer rename-swap. Readers only
// ever see either the old active pointer or the new one, never a
// partially-written bundle.
function applyVerifiedBundle(manifest, bundleText) {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    const sha = manifest.sha256;
    atomicWrite(bundleFile(sha), bundleText);
    atomicWrite(MANIFEST_FILE, JSON.stringify(manifest));
    atomicWrite(ACTIVE_POINTER, JSON.stringify({ sha256: sha, at: Date.now() }));
    pruneOldBundles(sha);
    return true;
  } catch (_) { return false; }
}

// ---- top-level orchestration (called from refresh.cjs's detached worker)

async function fetchAndRefreshConfig(timeoutMs) {
  if (!isDynamicConfigEnabled()) return { ok: false, reason: 'disabled' };

  const { vk } = gw.env();
  const base = configBaseUrl();
  if (!base || !vk) return { ok: false, reason: 'not-configured' };

  const manifestUrl = `${base}/plugin-config/manifest.json`;
  const mResp = await httpGet(manifestUrl, { 'x-bf-vk': vk, Accept: 'application/json' }, timeoutMs);
  if (!mResp || mResp.status !== 200 || !mResp.body) {
    writeLastError('manifest-fetch-failed', { status: mResp && mResp.status });
    return { ok: false, reason: 'manifest-fetch-failed' };
  }

  let manifest;
  try { manifest = JSON.parse(mResp.body); } catch (_) {
    writeLastError('manifest-not-json');
    return { ok: false, reason: 'manifest-not-json' };
  }
  if (!manifest || typeof manifest.sha256 !== 'string' || typeof manifest.bundleUrl !== 'string') {
    writeLastError('manifest-missing-fields');
    return { ok: false, reason: 'manifest-missing-fields' };
  }

  if (!verifyManifestSignature(manifest, EMBEDDED_PUBLIC_KEY_PEM)) {
    writeLastError('manifest-signature-invalid');
    return { ok: false, reason: 'manifest-signature-invalid' };
  }

  const cachedManifest = readCachedManifest();
  const cachedVersion = cachedManifest && cachedManifest.configVersion;
  if (isDowngrade(manifest.configVersion, cachedVersion)) {
    writeLastError('configVersion-downgrade', { attempted: manifest.configVersion, current: cachedVersion });
    return { ok: false, reason: 'configVersion-downgrade' };
  }

  const installed = getInstalledVersion();
  if (manifest.minBootstrapVersion && isBootstrapTooOld(manifest.minBootstrapVersion, installed)) {
    writeLastError('minBootstrapVersion-too-high', { required: manifest.minBootstrapVersion, installed });
    return { ok: false, reason: 'minBootstrapVersion-too-high' };
  }

  if (readActivePointer() === manifest.sha256) return { ok: true, reason: 'unchanged' };

  const bundleUrl = /^https?:\/\//i.test(manifest.bundleUrl) ? manifest.bundleUrl : `${base}${manifest.bundleUrl}`;
  const bResp = await httpGet(bundleUrl, { 'x-bf-vk': vk, Accept: 'application/json' }, timeoutMs);
  if (!bResp || bResp.status !== 200 || !bResp.body) {
    writeLastError('bundle-fetch-failed', { status: bResp && bResp.status });
    return { ok: false, reason: 'bundle-fetch-failed' };
  }

  const actualSha = sha256Hex(Buffer.from(bResp.body, 'utf8'));
  if (actualSha !== manifest.sha256) {
    writeLastError('bundle-sha-mismatch', { expected: manifest.sha256, actual: actualSha });
    return { ok: false, reason: 'bundle-sha-mismatch' };
  }

  let bundle;
  try { bundle = JSON.parse(bResp.body); } catch (_) {
    writeLastError('bundle-not-json');
    return { ok: false, reason: 'bundle-not-json' };
  }

  const schema = validateBundleSchema(bundle);
  if (!schema.ok) {
    writeLastError('bundle-schema-invalid', { errors: schema.errors });
    return { ok: false, reason: 'bundle-schema-invalid' };
  }

  const applied = applyVerifiedBundle(manifest, bResp.body);
  return applied ? { ok: true, reason: 'applied' } : { ok: false, reason: 'apply-failed' };
}

// ---- tunable precedence: ENV VAR > fetched config > built-in default

function resolveTunable(envVar, fetchedValue, builtinDefault, cast) {
  const raw = process.env[envVar];
  if (raw !== undefined && raw !== '') {
    const v = cast ? cast(raw) : raw;
    const bad = typeof v === 'number' && !Number.isFinite(v);
    if (!bad && v !== undefined && v !== null) return v;
  }
  if (fetchedValue !== undefined && fetchedValue !== null) return fetchedValue;
  return builtinDefault;
}

// Same precedence for boolean feature flags. env '0'/'1' win outright;
// otherwise the fetched boolean (if present) wins; otherwise builtinDefault.
function resolveFlag(envVar, fetchedValue, builtinDefault) {
  const raw = process.env[envVar];
  if (raw === '0') return false;
  if (raw === '1') return true;
  if (typeof fetchedValue === 'boolean') return fetchedValue;
  return builtinDefault;
}

module.exports = {
  CACHE_ROOT,
  CONFIG_DIR,
  MANIFEST_FILE,
  ACTIVE_POINTER,
  LAST_ERROR_FILE,
  EMBEDDED_PUBLIC_KEY_PEM,
  isDynamicConfigEnabled,
  httpGet,
  configBaseUrl,
  sha256Hex,
  canonicalManifestPayload,
  verifyManifestSignature,
  compareVersions,
  isBootstrapTooOld,
  getInstalledVersion,
  parseConfigVersion,
  isDowngrade,
  validateBundleSchema,
  readActivePointer,
  readCachedManifest,
  readActiveBundle,
  writeLastError,
  readLastError,
  applyVerifiedBundle,
  fetchAndRefreshConfig,
  resolveTunable,
  resolveFlag,
};
