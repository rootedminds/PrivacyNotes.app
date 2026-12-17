import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || './data');
const BLOBS_DIR = path.join(DATA_DIR, 'blobs');
const WEB_DIST_DIR = process.env.WEB_DIST_DIR ? path.resolve(process.env.WEB_DIST_DIR) : null;
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES || 128 * 1024 * 1024);

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(BLOBS_DIR, { recursive: true });

// Persistent signing secret so JWTs & challenge stamps survive server restarts.
function loadOrCreateSecret() {
  if (process.env.HOMELAB_JWT_SECRET) {
    return Buffer.from(process.env.HOMELAB_JWT_SECRET, 'utf8');
  }
  const secretPath = path.join(DATA_DIR, '.server-secret');
  if (fs.existsSync(secretPath)) {
    return Buffer.from(fs.readFileSync(secretPath, 'utf8').trim(), 'hex');
  }
  const fresh = crypto.randomBytes(32);
  fs.writeFileSync(secretPath, fresh.toString('hex') + '\n', { mode: 0o600 });
  return fresh;
}

const SERVER_SECRET = loadOrCreateSecret();
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const HEX32_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ---------------------------------------------------------------------------
// SQLite Schema
// ---------------------------------------------------------------------------

const db = new DatabaseSync(path.join(DATA_DIR, 'homelab.db'));
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
  CREATE TABLE IF NOT EXISTS auth_users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE,
    password_hash TEXT,
    pubkey TEXT,
    is_anonymous INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS refresh_tokens (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS nonces (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    purpose TEXT NOT NULL,
    digest TEXT,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS devices (
    user_pubkey TEXT NOT NULL,
    device_id TEXT NOT NULL,
    device_name TEXT NOT NULL DEFAULT 'Homelab Device',
    platform TEXT NOT NULL DEFAULT 'web',
    app_version TEXT,
    device_group TEXT,
    distribution TEXT,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    revoked_at TEXT,
    PRIMARY KEY (user_pubkey, device_id)
  );

  CREATE TABLE IF NOT EXISTS notes (
    id TEXT NOT NULL,
    user_pubkey TEXT NOT NULL,
    ciphertext TEXT,
    nonce TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    changed_at TEXT NOT NULL,
    deleted_at TEXT,
    delete_seal TEXT,
    key_epoch INTEGER NOT NULL DEFAULT 1,
    client_bind INTEGER NOT NULL DEFAULT 1,
    in_storage INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_pubkey, id)
  );
  CREATE INDEX IF NOT EXISTS idx_notes_changed ON notes(user_pubkey, changed_at, id);

  CREATE TABLE IF NOT EXISTS note_versions (
    id TEXT NOT NULL,
    user_pubkey TEXT NOT NULL,
    note_id TEXT NOT NULL,
    ciphertext TEXT,
    nonce TEXT NOT NULL,
    created_at TEXT NOT NULL,
    server_at TEXT NOT NULL,
    key_epoch INTEGER NOT NULL DEFAULT 1,
    in_storage INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_pubkey, id)
  );
  CREATE INDEX IF NOT EXISTS idx_note_versions_note ON note_versions(user_pubkey, note_id, server_at);

  CREATE TABLE IF NOT EXISTS user_settings (
    user_pubkey TEXT PRIMARY KEY,
    ciphertext TEXT NOT NULL,
    nonce TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    key_epoch INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS admin_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_pubkey TEXT NOT NULL,
    event TEXT NOT NULL,
    detail TEXT,
    created_at TEXT NOT NULL
  );
`);

// ---------------------------------------------------------------------------
// Crypto, Stamps & JWT Helpers
// ---------------------------------------------------------------------------

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function unb64url(str) {
  return Buffer.from(str, 'base64url');
}

function signJwt(payload) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', SERVER_SECRET).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

function verifyJwt(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = crypto.createHmac('sha256', SERVER_SECRET).update(`${header}.${body}`).digest();
  const actual = unb64url(sig);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
  try {
    const payload = JSON.parse(unb64url(body).toString('utf8'));
    if (typeof payload.exp === 'number' && payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

function makeStamp(scope, subject) {
  const ts = Math.floor(Date.now() / 1000);
  const mac = crypto.createHmac('sha256', SERVER_SECRET).update(`stamp:${scope}:${subject}:${ts}`).digest('hex');
  return `${ts}.${mac}`;
}

function verifyStamp(scope, subject, stamp) {
  if (typeof stamp !== 'string') return false;
  const dot = stamp.indexOf('.');
  if (dot <= 0) return false;
  const ts = Number(stamp.slice(0, dot));
  const macHex = stamp.slice(dot + 1);
  if (!Number.isInteger(ts) || !HEX32_RE.test(macHex)) return false;
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > 180) return false;
  const expected = crypto.createHmac('sha256', SERVER_SECRET).update(`stamp:${scope}:${subject}:${ts}`).digest();
  const actual = Buffer.from(macHex, 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function challengeDigest(purpose, value) {
  return crypto.createHash('sha256').update(JSON.stringify([`${purpose}-v2`, value])).digest('hex');
}

function accountActionDigest(action, targetDeviceId) {
  return crypto.createHash('sha256').update(JSON.stringify([`${action}-v1`, action === 'device-revoke' ? targetDeviceId : null])).digest('hex');
}

function verifyEd25519(pubkeyHex, message, sigHex) {
  if (!HEX32_RE.test(pubkeyHex) || typeof sigHex !== 'string' || !/^[0-9a-f]{128}$/.test(sigHex)) {
    return false;
  }
  try {
    const pubDer = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(pubkeyHex, 'hex')]);
    const keyObj = crypto.createPublicKey({ key: pubDer, format: 'der', type: 'spki' });
    return crypto.verify(null, Buffer.from(message, 'utf8'), keyObj, Buffer.from(sigHex, 'hex'));
  } catch {
    return false;
  }
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, expectedHex] = stored.split(':');
  const actual = crypto.scryptSync(password, salt, 32);
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// Monotonic ISO timestamp helper per account so keyset cursor (changed_at, id) never misses writes.
const lastChangedMsByPubkey = new Map();
function nextChangedAt(pubkey) {
  const prev = lastChangedMsByPubkey.get(pubkey) ?? 0;
  let maxDb = 0;
  const row = db.prepare('SELECT MAX(changed_at) AS m FROM notes WHERE user_pubkey = ?').get(pubkey);
  if (row?.m) {
    const parsed = Date.parse(row.m);
    if (Number.isFinite(parsed)) maxDb = parsed;
  }
  const next = Math.max(Date.now(), prev + 1, maxDb + 1);
  lastChangedMsByPubkey.set(pubkey, next);
  return new Date(next).toISOString();
}

function issueSession(userRow, existingSessionId) {
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresIn = 3600;
  const expiresAt = nowSec + expiresIn;
  const sessionId = existingSessionId || crypto.randomUUID();
  const refreshToken = crypto.randomBytes(32).toString('base64url');
  const appMetadata = userRow.pubkey ? { pubkey: userRow.pubkey, provider: 'homelab' } : {};
  const payload = {
    aud: 'authenticated',
    exp: expiresAt,
    iat: nowSec,
    iss: 'homelab-auth',
    sub: userRow.id,
    email: userRow.email ?? '',
    role: 'authenticated',
    aal: 'aal1',
    session_id: sessionId,
    is_anonymous: Boolean(userRow.is_anonymous),
    app_metadata: appMetadata,
    user_metadata: {},
  };
  const accessToken = signJwt(payload);
  db.prepare('INSERT INTO refresh_tokens (token, user_id, session_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(refreshToken, userRow.id, sessionId, nowSec + 30 * 86400, new Date().toISOString());

  return {
    access_token: accessToken,
    token_type: 'bearer',
    expires_in: expiresIn,
    expires_at: expiresAt,
    refresh_token: refreshToken,
    user: {
      id: userRow.id,
      aud: 'authenticated',
      role: 'authenticated',
      email: userRow.email ?? '',
      app_metadata: appMetadata,
      user_metadata: {},
      is_anonymous: Boolean(userRow.is_anonymous),
      created_at: userRow.created_at,
      updated_at: userRow.updated_at,
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP Helpers
// ---------------------------------------------------------------------------

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', CORS_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'authorization, apikey, x-client-info, content-type, content-profile, accept-profile, prefer, x-upsert, cache-control, x-supabase-api-version, accept, range',
  );
  res.setHeader('Access-Control-Expose-Headers', 'content-range, content-length, x-homelab-server');
  res.setHeader('X-Homelab-Server', '1');
}

function sendJson(res, status, data, extraHeaders = {}) {
  setCors(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(data === undefined ? '' : JSON.stringify(data));
}

function sendEmpty(res, status, extraHeaders = {}) {
  setCors(res);
  res.writeHead(status, extraHeaders);
  res.end();
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw Object.assign(new Error('Payload too large'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req) {
  const buf = await readBody(req);
  if (buf.length === 0) return {};
  return JSON.parse(buf.toString('utf8'));
}

function getBearerToken(req) {
  const auth = req.headers.authorization || '';
  if (!auth.toLowerCase().startsWith('bearer ')) return null;
  return auth.slice(7).trim();
}

function requireAuth(req, res) {
  const token = getBearerToken(req);
  if (!token) {
    sendJson(res, 401, { error: 'missing_bearer', message: 'Missing bearer token' });
    return null;
  }
  const claims = verifyJwt(token);
  if (!claims || !claims.sub) {
    sendJson(res, 401, { error: 'invalid_session', code: 'PGRST301', message: 'Invalid or expired JWT' });
    return null;
  }
  return claims;
}

function requireLinkedPubkey(req, res) {
  const claims = requireAuth(req, res);
  if (!claims) return null;
  const pubkey = claims.app_metadata?.pubkey;
  if (!pubkey || !HEX32_RE.test(pubkey)) {
    sendJson(res, 403, { error: 'pubkey_not_linked', message: 'Account pubkey is not linked' });
    return null;
  }
  return { claims, pubkey };
}

// ---------------------------------------------------------------------------
// Auth & Edge Functions
// ---------------------------------------------------------------------------

async function handleAuth(req, res, url) {
  const sub = url.pathname.replace(/^\/auth\/v1/, '');

  if (req.method === 'POST' && sub === '/signup') {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    db.prepare('INSERT INTO auth_users (id, email, password_hash, pubkey, is_anonymous, created_at, updated_at) VALUES (?, NULL, NULL, NULL, 1, ?, ?)')
      .run(id, now, now);
    const userRow = db.prepare('SELECT * FROM auth_users WHERE id = ?').get(id);
    return sendJson(res, 200, issueSession(userRow));
  }

  if (req.method === 'POST' && sub === '/token') {
    const grantType = url.searchParams.get('grant_type');
    const body = await readJsonBody(req);
    if (grantType === 'password') {
      const email = String(body.email || '').toLowerCase().trim();
      const password = String(body.password || '');
      const userRow = db.prepare('SELECT * FROM auth_users WHERE email = ?').get(email);
      if (!userRow || !verifyPassword(password, userRow.password_hash)) {
        return sendJson(res, 400, {
          code: 'invalid_credentials',
          error_code: 'invalid_credentials',
          msg: 'Invalid login credentials',
          message: 'Invalid login credentials',
        });
      }
      return sendJson(res, 200, issueSession(userRow));
    }
    if (grantType === 'refresh_token') {
      const rt = String(body.refresh_token || '');
      const row = db.prepare('SELECT * FROM refresh_tokens WHERE token = ?').get(rt);
      if (!row || row.expires_at < Math.floor(Date.now() / 1000)) {
        return sendJson(res, 400, {
          code: 'refresh_token_not_found',
          error_code: 'refresh_token_not_found',
          msg: 'Invalid Refresh Token',
          message: 'Invalid Refresh Token',
        });
      }
      db.prepare('DELETE FROM refresh_tokens WHERE token = ?').run(rt);
      const userRow = db.prepare('SELECT * FROM auth_users WHERE id = ?').get(row.user_id);
      if (!userRow) {
        return sendJson(res, 401, { code: 'user_not_found', msg: 'User not found' });
      }
      return sendJson(res, 200, issueSession(userRow, row.session_id));
    }
    return sendJson(res, 400, { error: 'unsupported_grant_type' });
  }

  if (req.method === 'GET' && sub === '/user') {
    const claims = requireAuth(req, res);
    if (!claims) return;
    const userRow = db.prepare('SELECT * FROM auth_users WHERE id = ?').get(claims.sub);
    if (!userRow) {
      return sendJson(res, 401, { code: 'user_not_found', message: 'User not found' });
    }
    return sendJson(res, 200, {
      id: userRow.id,
      aud: 'authenticated',
      role: 'authenticated',
      email: userRow.email ?? '',
      app_metadata: userRow.pubkey ? { pubkey: userRow.pubkey, provider: 'homelab' } : {},
      user_metadata: {},
      is_anonymous: Boolean(userRow.is_anonymous),
      created_at: userRow.created_at,
      updated_at: userRow.updated_at,
    });
  }

  if (req.method === 'POST' && sub === '/logout') {
    const claims = requireAuth(req, res);
    if (claims?.session_id) {
      db.prepare('DELETE FROM refresh_tokens WHERE session_id = ?').run(claims.session_id);
    }
    return sendEmpty(res, 204);
  }

  return sendJson(res, 404, { error: 'not_found' });
}

async function handleFunction(req, res, url) {
  const fnName = url.pathname.replace(/^\/functions\/v1\//, '');
  const body = await readJsonBody(req);

  if (fnName === 'link-pubkey') {
    if (body.op === 'resolve-nonce') {
      const pubkey = String(body.pubkey || '');
      if (!HEX32_RE.test(pubkey)) return sendJson(res, 400, { error: 'invalid_pubkey' });
      return sendJson(res, 200, { nonce: makeStamp('resolve', pubkey) });
    }
    if (body.op === 'resolve') {
      const pubkey = String(body.pubkey || '');
      const nonce = String(body.nonce || '');
      const sig = String(body.signature || '');
      if (!verifyStamp('resolve', pubkey, nonce)) return sendJson(res, 400, { error: 'nonce_invalid' });
      if (!verifyEd25519(pubkey, `resolve:${pubkey}:${nonce}`, sig)) {
        return sendJson(res, 401, { error: 'invalid_signature' });
      }
      const existing = db.prepare('SELECT 1 FROM auth_users WHERE pubkey = ?').get(pubkey);
      return sendJson(res, 200, existing ? { status: 'current', accountId: pubkey, epoch: 1 } : { status: 'unknown' });
    }

    const claims = requireAuth(req, res);
    if (!claims) return;

    if (body.op === 'link-stamp') {
      return sendJson(res, 200, { stamp: makeStamp('link', claims.sub) });
    }
    if (body.op === 'bind-nonce') {
      const nonceId = crypto.randomUUID();
      db.prepare('INSERT INTO nonces (id, user_id, purpose, digest, expires_at) VALUES (?, ?, ?, ?, ?)')
        .run(nonceId, claims.sub, 'bind-session', null, Math.floor(Date.now() / 1000) + 120);
      return sendJson(res, 200, { nonceId });
    }
    if (body.op === 'bind-session') {
      const pubkey = claims.app_metadata?.pubkey;
      const nonceId = String(body.nonceId || '');
      const sig = String(body.signature || '');
      const row = db.prepare('SELECT * FROM nonces WHERE id = ? AND user_id = ? AND purpose = ?').get(nonceId, claims.sub, 'bind-session');
      if (!row || row.expires_at < Math.floor(Date.now() / 1000)) return sendJson(res, 400, { error: 'nonce_invalid' });
      db.prepare('DELETE FROM nonces WHERE id = ?').run(nonceId);
      if (!pubkey || !verifyEd25519(pubkey, `bind-session:${nonceId}:${claims.sub}:${claims.session_id}:${pubkey}`, sig)) {
        return sendJson(res, 401, { error: 'invalid_signature' });
      }
      return sendJson(res, 200, { ok: true });
    }

    // Link pubkey to session (+ attach email/password for fast future logins).
    const pubkey = String(body.pubkey || '');
    const signature = String(body.signature || '');
    const stamp = body.stamp ? String(body.stamp) : null;
    const authPassword = typeof body.authPassword === 'string' ? body.authPassword : null;

    if (!HEX32_RE.test(pubkey)) return sendJson(res, 400, { error: 'invalid_pubkey' });
    if (!stamp || !verifyStamp('link', claims.sub, stamp)) return sendJson(res, 400, { error: 'stamp_invalid' });

    const digest = challengeDigest('link', authPassword);
    const msg = `link:${claims.sub}:${digest}:${stamp}`;
    if (!verifyEd25519(pubkey, msg, signature)) {
      return sendJson(res, 401, { error: 'invalid_signature' });
    }

    const now = new Date().toISOString();
    const email = `${pubkey}@phrase.privacynotes.app`;
    const currentUser = db.prepare('SELECT * FROM auth_users WHERE id = ?').get(claims.sub);
    if (!currentUser) return sendJson(res, 401, { error: 'invalid_session' });

    const ownerUser = db.prepare('SELECT * FROM auth_users WHERE pubkey = ?').get(pubkey);
    if (ownerUser && ownerUser.id !== claims.sub) {
      // Another session already owns this pubkey — bind this anonymous user to the same pubkey if it's unlinked.
      db.prepare('UPDATE auth_users SET pubkey = ?, updated_at = ? WHERE id = ?').run(pubkey, now, claims.sub);
    } else {
      const pwHash = !currentUser.password_hash && authPassword ? hashPassword(authPassword) : currentUser.password_hash;
      const nextEmail = !currentUser.email && authPassword ? email : currentUser.email;
      const isAnon = nextEmail ? 0 : currentUser.is_anonymous;
      db.prepare('UPDATE auth_users SET pubkey = ?, email = ?, password_hash = ?, is_anonymous = ?, updated_at = ? WHERE id = ?')
        .run(pubkey, nextEmail, pwHash, isAnon, now, claims.sub);
    }
    return sendJson(res, 200, { ok: true, pubkey });
  }

  if (fnName === 'register-device') {
    const authCtx = requireLinkedPubkey(req, res);
    if (!authCtx) return;
    const { claims, pubkey } = authCtx;

    if (body.action === 'stamp') {
      return sendJson(res, 200, { stamp: makeStamp('register-device', claims.sub) });
    }

    const deviceId = String(body.device_id || '');
    const sig = String(body.signature || '');
    const stamp = body.stamp ? String(body.stamp) : null;
    const reactivate = body.reactivate === undefined ? null : Boolean(body.reactivate);

    if (!/^[0-9a-f]{32}$/.test(deviceId)) return sendJson(res, 400, { error: 'invalid_device_id' });
    if (!stamp || !verifyStamp('register-device', claims.sub, stamp)) return sendJson(res, 400, { error: 'stamp_invalid' });

    const digest = challengeDigest('register-device', reactivate);
    const msg = `register-device:${claims.sub}:${deviceId}:${digest}:${stamp}`;
    if (!verifyEd25519(pubkey, msg, sig)) {
      return sendJson(res, 401, { error: 'invalid_signature' });
    }

    const now = new Date().toISOString();
    const existing = db.prepare('SELECT * FROM devices WHERE user_pubkey = ? AND device_id = ?').get(pubkey, deviceId);
    if (existing && existing.revoked_at && reactivate !== true) {
      return sendJson(res, 403, { error: 'device_revoked' });
    }

    db.prepare(`
      INSERT INTO devices (user_pubkey, device_id, device_name, platform, app_version, distribution, created_at, last_seen_at, revoked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(user_pubkey, device_id) DO UPDATE SET
        device_name = excluded.device_name,
        platform = excluded.platform,
        app_version = excluded.app_version,
        distribution = excluded.distribution,
        last_seen_at = excluded.last_seen_at,
        revoked_at = NULL
    `).run(
      pubkey,
      deviceId,
      String(body.device_name || 'Device').slice(0, 120),
      String(body.platform || 'web').slice(0, 40),
      body.app_version ? String(body.app_version).slice(0, 40) : null,
      body.distribution ? String(body.distribution).slice(0, 20) : null,
      existing?.created_at ?? now,
      now,
    );

    return sendJson(res, 200, { ok: true, is_pro: true });
  }

  if (fnName === 'revoke-device' || fnName === 'delete-account') {
    const authCtx = requireLinkedPubkey(req, res);
    if (!authCtx) return;
    const { claims, pubkey } = authCtx;
    const action = fnName === 'revoke-device' ? 'device-revoke' : 'account-delete';

    if (body.action === 'nonce') {
      const target = fnName === 'revoke-device' ? String(body.target_device_id || '') : null;
      const digest = accountActionDigest(action, target);
      const nonceId = crypto.randomUUID();
      db.prepare('INSERT INTO nonces (id, user_id, purpose, digest, expires_at) VALUES (?, ?, ?, ?, ?)')
        .run(nonceId, claims.sub, action, digest, Math.floor(Date.now() / 1000) + 120);
      return sendJson(res, 200, { nonceId, digest });
    }

    const nonceId = String(body.nonceId || '');
    const sig = String(body.signature || '');
    const target = fnName === 'revoke-device' ? String(body.target_device_id || '') : null;
    const nonceRow = db.prepare('SELECT * FROM nonces WHERE id = ? AND user_id = ? AND purpose = ?').get(nonceId, claims.sub, action);
    if (!nonceRow || nonceRow.expires_at < Math.floor(Date.now() / 1000)) {
      return sendJson(res, 400, { error: 'nonce_invalid' });
    }
    db.prepare('DELETE FROM nonces WHERE id = ?').run(nonceId);

    const expectedDigest = accountActionDigest(action, target);
    if (nonceRow.digest !== expectedDigest) return sendJson(res, 400, { error: 'digest_mismatch' });

    const msg = `${action}:${nonceId}:${claims.sub}:${claims.session_id}:${pubkey}:${expectedDigest}`;
    if (!verifyEd25519(pubkey, msg, sig)) {
      return sendJson(res, 401, { error: 'invalid_signature' });
    }

    if (fnName === 'revoke-device') {
      db.prepare('UPDATE devices SET revoked_at = ? WHERE user_pubkey = ? AND device_id = ?')
        .run(new Date().toISOString(), pubkey, target);
      return sendJson(res, 200, { ok: true });
    }

    // delete-account: remove all ciphertext rows and encrypted blobs for pubkey.
    db.prepare('DELETE FROM notes WHERE user_pubkey = ?').run(pubkey);
    db.prepare('DELETE FROM note_versions WHERE user_pubkey = ?').run(pubkey);
    db.prepare('DELETE FROM user_settings WHERE user_pubkey = ?').run(pubkey);
    db.prepare('DELETE FROM devices WHERE user_pubkey = ?').run(pubkey);
    db.prepare('DELETE FROM admin_events WHERE user_pubkey = ?').run(pubkey);
    db.prepare('DELETE FROM auth_users WHERE pubkey = ?').run(pubkey);
    fs.rmSync(path.join(BLOBS_DIR, pubkey), { recursive: true, force: true });
    return sendJson(res, 200, { ok: true });
  }

  // Cloud-only functions disabled in homelab mode.
  return sendJson(res, 404, { error: 'disabled_in_homelab', message: `Function ${fnName} is disabled in homelab mode.` });
}

// ---------------------------------------------------------------------------
// PostgREST Query Compiler (scoped strictly to user_pubkey)
// ---------------------------------------------------------------------------

const TABLE_COLUMNS = {
  notes: new Set(['id', 'user_pubkey', 'ciphertext', 'nonce', 'created_at', 'updated_at', 'changed_at', 'deleted_at', 'delete_seal', 'key_epoch', 'client_bind', 'in_storage']),
  note_versions: new Set(['id', 'user_pubkey', 'note_id', 'ciphertext', 'nonce', 'created_at', 'server_at', 'key_epoch', 'in_storage']),
  user_settings: new Set(['user_pubkey', 'ciphertext', 'nonce', 'updated_at', 'key_epoch']),
  devices: new Set(['user_pubkey', 'device_id', 'device_name', 'platform', 'app_version', 'device_group', 'distribution', 'created_at', 'last_seen_at', 'revoked_at']),
  admin_events: new Set(['id', 'user_pubkey', 'event', 'detail', 'created_at']),
};

const TABLE_OWNER_COL = {
  notes: 'user_pubkey',
  note_versions: 'user_pubkey',
  user_settings: 'user_pubkey',
  devices: 'user_pubkey',
  admin_events: 'user_pubkey',
};

function coerceVal(col, raw) {
  if (raw === 'true') return 1;
  if (raw === 'false') return 0;
  if ((col === 'key_epoch' || col === 'client_bind') && /^-?\d+$/.test(raw)) return Number(raw);
  return raw;
}

function splitTopLevelCommas(str) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(str.slice(start));
  return parts.filter(Boolean);
}

function parseFilterExpr(allowedCols, expr, params) {
  // Handle nested and(...) / or(...) inside PostgREST `or=(...)`.
  const andMatch = /^and\((.*)\)$/.exec(expr);
  if (andMatch) {
    const inner = splitTopLevelCommas(andMatch[1]).map((e) => parseFilterExpr(allowedCols, e, params)).filter(Boolean);
    return inner.length ? `(${inner.join(' AND ')})` : '1=1';
  }
  const orMatch = /^or\((.*)\)$/.exec(expr);
  if (orMatch) {
    const inner = splitTopLevelCommas(orMatch[1]).map((e) => parseFilterExpr(allowedCols, e, params)).filter(Boolean);
    return inner.length ? `(${inner.join(' OR ')})` : '1=1';
  }

  const firstDot = expr.indexOf('.');
  if (firstDot <= 0) return null;
  const col = expr.slice(0, firstDot);
  if (!allowedCols.has(col)) return null;
  const rest = expr.slice(firstDot + 1);
  return parseColumnCondition(col, rest, params);
}

function parseColumnCondition(col, cond, params) {
  if (cond === 'is.null') return `${col} IS NULL`;
  if (cond === 'is.not_null' || cond === 'not.is.null') return `${col} IS NOT NULL`;

  const inMatch = /^in\.\((.*)\)$/.exec(cond);
  if (inMatch) {
    const vals = inMatch[1]
      .split(',')
      .map((v) => v.trim().replace(/^"(.*)"$/, '$1'))
      .filter((v) => v.length > 0);
    if (vals.length === 0) return '0=1';
    const placeholders = vals.map(() => '?').join(', ');
    for (const v of vals) params.push(coerceVal(col, v));
    return `${col} IN (${placeholders})`;
  }

  const dot = cond.indexOf('.');
  if (dot <= 0) return null;
  const op = cond.slice(0, dot);
  const raw = cond.slice(dot + 1);
  const val = coerceVal(col, raw);
  const ops = { eq: '=', neq: '!=', gt: '>', gte: '>=', lt: '<', lte: '<=' };
  const sqlOp = ops[op];
  if (!sqlOp) return null;
  params.push(val);
  return `${col} ${sqlOp} ?`;
}

function buildWhereClause(table, pubkey, searchParams) {
  const allowedCols = TABLE_COLUMNS[table];
  const ownerCol = TABLE_OWNER_COL[table];
  const clauses = [`${ownerCol} = ?`];
  const params = [pubkey];

  for (const [key, value] of searchParams.entries()) {
    if (key === 'select' || key === 'order' || key === 'limit' || key === 'offset' || key === 'on_conflict') continue;
    if (key === 'or') {
      const m = /^\((.*)\)$/.exec(value);
      if (m) {
        const parts = splitTopLevelCommas(m[1]).map((e) => parseFilterExpr(allowedCols, e, params)).filter(Boolean);
        if (parts.length > 0) clauses.push(`(${parts.join(' OR ')})`);
      }
      continue;
    }
    if (!allowedCols.has(key)) continue;
    const sql = parseColumnCondition(key, value, params);
    if (sql) clauses.push(sql);
  }
  return { whereSql: clauses.join(' AND '), params };
}

function parseSelectCols(table, selectParam) {
  const allowedCols = TABLE_COLUMNS[table];
  if (!selectParam || selectParam === '*') return [...allowedCols];
  const requested = selectParam.split(',').map((s) => s.trim()).filter((c) => allowedCols.has(c));
  return requested.length > 0 ? requested : [...allowedCols];
}

function normalizeRowOut(table, row) {
  if (!row) return row;
  if (table === 'notes' || table === 'note_versions') {
    return {
      ...row,
      in_storage: Boolean(row.in_storage),
    };
  }
  return row;
}

function parsePrefer(req) {
  const raw = String(req.headers.prefer || '');
  const parts = raw.split(',').map((s) => s.trim().toLowerCase());
  return {
    representation: parts.includes('return=representation'),
    countExact: parts.includes('count=exact'),
    mergeDuplicates: parts.includes('resolution=merge-duplicates'),
  };
}

// ---------------------------------------------------------------------------
// RPC Handlers
// ---------------------------------------------------------------------------

function blobStatsForPubkey(pubkey) {
  const dir = path.join(BLOBS_DIR, pubkey);
  if (!fs.existsSync(dir)) return { count: 0, totalBytes: 0 };
  let count = 0;
  let totalBytes = 0;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile()) {
        count++;
        totalBytes += st.size;
      }
    } catch { /* ignore */ }
  }
  return { count, totalBytes };
}

async function handleRpc(req, res, url) {
  const authCtx = requireLinkedPubkey(req, res);
  if (!authCtx) return;
  const { pubkey } = authCtx;
  const fn = url.pathname.replace(/^\/rest\/v1\/rpc\//, '');
  const body = await readJsonBody(req);

  if (fn === 'is_pro') return sendJson(res, 200, true);
  if (fn === 'own_storage_open') return sendJson(res, 200, false);
  if (fn === 'account_status') {
    return sendJson(res, 200, {
      managed: false,
      deleted: false,
      canonical_uid: authCtx.claims.sub,
      wrong_login: false,
      setup_enabled: false,
      custodial: false,
      connections: [],
    });
  }
  if (fn === 'account_key_ring') {
    return sendJson(res, 200, { epoch: 1, key_ring: null, rotated_at: null });
  }
  if (fn === 'dms_check') {
    return sendJson(res, 200, { months: null, wipe_gen: 0, wiped_at: null, deletes_on: null });
  }
  if (fn === 'dms_set') return sendJson(res, 200, true);
  if (fn === 'mfa_status') {
    return sendJson(res, 200, {
      available: true,
      setup_enabled: false,
      enrolled: false,
      satisfied: true,
      provider: 'phrase',
      wrong_login: false,
      can_enroll: false,
      reason: null,
    });
  }
  if (fn === 'custodial_release_pending') return sendJson(res, 200, []);
  if (fn === 'custodial_release_notices') {
    return sendJson(res, 200, { now: new Date().toISOString(), times: [] });
  }
  if (fn === 'get_my_storage_subs') return sendJson(res, 200, []);
  if (fn === 'get_storage_sub_status' || fn === 'has_active_storage_sub') return sendJson(res, 200, false);

  if (fn === 'device_registered') {
    const deviceId = String(body.p_device_id || '');
    const row = db.prepare('SELECT revoked_at FROM devices WHERE user_pubkey = ? AND device_id = ?').get(pubkey, deviceId);
    return sendJson(res, 200, Boolean(row && !row.revoked_at));
  }

  if (fn === 'device_heartbeat') {
    const deviceId = String(body.p_device_id || '');
    const appVersion = body.p_app_version ? String(body.p_app_version).slice(0, 40) : null;
    const row = db.prepare('SELECT revoked_at FROM devices WHERE user_pubkey = ? AND device_id = ?').get(pubkey, deviceId);
    if (!row || row.revoked_at) return sendJson(res, 200, false);
    db.prepare('UPDATE devices SET last_seen_at = ?, app_version = COALESCE(?, app_version) WHERE user_pubkey = ? AND device_id = ?')
      .run(new Date().toISOString(), appVersion, pubkey, deviceId);
    return sendJson(res, 200, true);
  }

  if (fn === 'sync_tick') {
    const deviceId = String(body.p_device_id || '');
    const notesAt = body.p_notes_at ? String(body.p_notes_at) : null;
    const notesId = body.p_notes_id ? String(body.p_notes_id) : null;
    const dev = db.prepare('SELECT revoked_at FROM devices WHERE user_pubkey = ? AND device_id = ?').get(pubkey, deviceId);
    if (!dev || dev.revoked_at) {
      return sendJson(res, 200, { status: 'revoked' });
    }
    db.prepare('UPDATE devices SET last_seen_at = ?, app_version = COALESCE(?, app_version) WHERE user_pubkey = ? AND device_id = ?')
      .run(new Date().toISOString(), body.p_app_version ? String(body.p_app_version).slice(0, 40) : null, pubkey, deviceId);

    let notesChanged = true;
    if (notesAt && notesId) {
      const newer = db.prepare(
        'SELECT 1 FROM notes WHERE user_pubkey = ? AND (changed_at > ? OR (changed_at = ? AND id > ?)) LIMIT 1',
      ).get(pubkey, notesAt, notesAt, notesId);
      notesChanged = Boolean(newer);
    }

    const settingsRow = db.prepare('SELECT nonce, key_epoch FROM user_settings WHERE user_pubkey = ?').get(pubkey);
    const noteCounts = db.prepare('SELECT COUNT(*) AS c, COALESCE(SUM(LENGTH(ciphertext)), 0) AS bytes FROM notes WHERE user_pubkey = ? AND deleted_at IS NULL').get(pubkey);
    const blobs = blobStatsForPubkey(pubkey);

    return sendJson(res, 200, {
      status: 'ok',
      notes_changed: notesChanged,
      settings_nonce: settingsRow?.nonce ?? null,
      settings_key_epoch: settingsRow?.key_epoch ?? null,
      inbox_count: 0,
      inbox_max_at: null,
      ext_key_tag: null,
      ext_sig: '',
      ext_copy_count: 0,
      ext_copy_max_at: null,
      is_pro: true,
      pro_amount_cents: 0,
      storage_past_due: false,
      quota: {
        max_notes: 1_000_000,
        max_total_bytes: 1_099_511_627_776,
        max_image_bytes: 1_099_511_627_776,
        note_count: Number(noteCounts?.c || 0),
        total_bytes: Number(noteCounts?.bytes || 0) + blobs.totalBytes,
        image_bytes: blobs.totalBytes,
        quota_exceeded_since: null,
      },
      custodial_release_id: null,
      custodial_release_wait_until: null,
    });
  }

  if (fn === 'tombstone_notes') {
    const ids = Array.isArray(body.p_ids) ? body.p_ids.map(String) : [];
    const seals = Array.isArray(body.p_seals) ? body.p_seals : [];
    const now = new Date().toISOString();
    const updatedIds = [];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const seal = seals[i] != null ? String(seals[i]) : null;
      const changedAt = nextChangedAt(pubkey);
      const info = db.prepare(
        'UPDATE notes SET deleted_at = ?, delete_seal = ?, ciphertext = NULL, changed_at = ? WHERE user_pubkey = ? AND id = ? AND deleted_at IS NULL',
      ).run(now, seal, changedAt, pubkey, id);
      if (info.changes > 0) updatedIds.push(id);
    }
    return sendJson(res, 200, updatedIds);
  }

  if (fn === 'get_my_quota_status' || fn === 'get_my_quota_limits' || fn === 'recalculate_my_quota') {
    const noteCounts = db.prepare('SELECT COUNT(*) AS c, COALESCE(SUM(LENGTH(ciphertext)), 0) AS bytes FROM notes WHERE user_pubkey = ? AND deleted_at IS NULL').get(pubkey);
    const blobs = blobStatsForPubkey(pubkey);
    return sendJson(res, 200, {
      max_notes: 1_000_000,
      max_total_bytes: 1_099_511_627_776,
      max_image_bytes: 1_099_511_627_776,
      note_count: Number(noteCounts?.c || 0),
      total_bytes: Number(noteCounts?.bytes || 0) + blobs.totalBytes,
      image_bytes: blobs.totalBytes,
      quota_exceeded_since: null,
    });
  }

  if (fn === 'adjust_blob_bytes') {
    return sendJson(res, 200, null);
  }

  if (fn === 'blob_exists') {
    const uuid = String(body.p_uuid || '');
    const exists = UUID_RE.test(uuid) && fs.existsSync(path.join(BLOBS_DIR, pubkey, uuid));
    return sendJson(res, 200, { in_r2: false, in_supabase: exists });
  }

  if (fn === 'blob_list') {
    const after = body.p_after ? String(body.p_after) : null;
    const limit = Math.min(Number(body.p_limit || 100), 1000);
    const dir = path.join(BLOBS_DIR, pubkey);
    if (!fs.existsSync(dir)) return sendJson(res, 200, []);
    const entries = fs
      .readdirSync(dir)
      .filter((name) => UUID_RE.test(name) && (!after || name > after))
      .sort()
      .slice(0, limit)
      .map((uuid) => {
        const st = fs.statSync(path.join(dir, uuid));
        return {
          uuid,
          size: st.size,
          created_at: st.birthtime.toISOString(),
          updated_at: st.mtime.toISOString(),
        };
      });
    return sendJson(res, 200, entries);
  }

  if (fn === 'note_version_retire' || fn === 'reencrypt_note_version') {
    return sendJson(res, 200, null);
  }

  return sendJson(res, 404, { code: 'PGRST202', message: `RPC ${fn} not found` });
}

// ---------------------------------------------------------------------------
// PostgREST Table Handlers
// ---------------------------------------------------------------------------

async function handleRestTable(req, res, url) {
  const authCtx = requireLinkedPubkey(req, res);
  if (!authCtx) return;
  const { pubkey } = authCtx;
  const table = url.pathname.replace(/^\/rest\/v1\//, '');

  // Inert reads for unused cloud-only metadata tables.
  if (table === 'pro_pubkeys') return sendJson(res, 200, req.headers.accept?.includes('vnd.pgrst.object') ? null : []);
  if (table === 'pubkey_quotas') {
    const row = { user_pubkey: pubkey, note_count: 0, total_bytes: 0, image_bytes: 0, updated_at: new Date().toISOString() };
    return sendJson(res, 200, req.headers.accept?.includes('vnd.pgrst.object') ? row : [row]);
  }
  if (table === 'own_storage_records' || table === 'pending_blob_gc' || table === 'pending_storage_gc') {
    if (req.headers.accept?.includes('vnd.pgrst.object')) {
      return sendJson(res, 406, { code: 'PGRST116', message: 'The result contains 0 rows' });
    }
    return sendJson(res, 200, []);
  }

  if (!TABLE_COLUMNS[table]) {
    return sendJson(res, 404, { code: '42P01', message: `Unknown table ${table}` });
  }

  const prefer = parsePrefer(req);
  const acceptObj = String(req.headers.accept || '').includes('application/vnd.pgrst.object+json');
  const selectCols = parseSelectCols(table, url.searchParams.get('select'));

  if (req.method === 'GET' || req.method === 'HEAD') {
    const { whereSql, params } = buildWhereClause(table, pubkey, url.searchParams);
    const orderRaw = url.searchParams.get('order');
    let orderSql = '';
    if (orderRaw) {
      const orderParts = orderRaw
        .split(',')
        .map((part) => {
          const [c, dir] = part.trim().split('.');
          if (!TABLE_COLUMNS[table].has(c)) return null;
          return `${c} ${dir?.toLowerCase() === 'desc' ? 'DESC' : 'ASC'}`;
        })
        .filter(Boolean);
      if (orderParts.length > 0) orderSql = ` ORDER BY ${orderParts.join(', ')}`;
    }
    const limitVal = url.searchParams.get('limit');
    const offsetVal = url.searchParams.get('offset');
    let limitSql = '';
    if (limitVal && /^\d+$/.test(limitVal)) limitSql += ` LIMIT ${Number(limitVal)}`;
    if (offsetVal && /^\d+$/.test(offsetVal)) limitSql += ` OFFSET ${Number(offsetVal)}`;

    const totalCount = prefer.countExact
      ? Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${whereSql}`).get(...params)?.c || 0)
      : null;

    const headers = {};
    if (totalCount !== null) {
      headers['Content-Range'] = `0-0/${totalCount}`;
    }

    if (req.method === 'HEAD') {
      return sendEmpty(res, 200, headers);
    }

    const rows = db
      .prepare(`SELECT ${selectCols.join(', ')} FROM ${table} WHERE ${whereSql}${orderSql}${limitSql}`)
      .all(...params)
      .map((r) => normalizeRowOut(table, r));

    if (acceptObj) {
      if (rows.length !== 1) {
        return sendJson(res, 406, { code: 'PGRST116', message: `JSON object requested, multiple (or no) rows returned (${rows.length})` });
      }
      return sendJson(res, 200, rows[0], headers);
    }
    return sendJson(res, 200, rows, headers);
  }

  if (req.method === 'POST') {
    const rawBody = await readJsonBody(req);
    const items = Array.isArray(rawBody) ? rawBody : [rawBody];
    const now = new Date().toISOString();
    const inserted = [];

    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if (table === 'notes') {
        const id = String(item.id || crypto.randomUUID());
        const changedAt = nextChangedAt(pubkey);
        const existing = db.prepare('SELECT id FROM notes WHERE user_pubkey = ? AND id = ?').get(pubkey, id);
        if (existing && !prefer.mergeDuplicates) {
          return sendJson(res, 409, { code: '23505', message: 'duplicate key value violates unique constraint' });
        }
        if (existing) {
          db.prepare(`
            UPDATE notes SET ciphertext = ?, nonce = ?, updated_at = ?, changed_at = ?, key_epoch = ?, client_bind = ?, in_storage = ?
            WHERE user_pubkey = ? AND id = ?
          `).run(
            item.ciphertext ?? null,
            String(item.nonce || ''),
            String(item.updated_at || now),
            changedAt,
            Number(item.key_epoch ?? 1),
            Number(item.client_bind ?? 1),
            item.in_storage ? 1 : 0,
            pubkey,
            id,
          );
        } else {
          db.prepare(`
            INSERT INTO notes (id, user_pubkey, ciphertext, nonce, created_at, updated_at, changed_at, deleted_at, delete_seal, key_epoch, client_bind, in_storage)
            VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)
          `).run(
            id,
            pubkey,
            item.ciphertext ?? null,
            String(item.nonce || ''),
            String(item.created_at || now),
            String(item.updated_at || now),
            changedAt,
            Number(item.key_epoch ?? 1),
            Number(item.client_bind ?? 1),
            item.in_storage ? 1 : 0,
          );
        }
        const row = db.prepare(`SELECT ${selectCols.join(', ')} FROM notes WHERE user_pubkey = ? AND id = ?`).get(pubkey, id);
        inserted.push(normalizeRowOut(table, row));
      } else if (table === 'note_versions') {
        const id = String(item.id || crypto.randomUUID());
        db.prepare(`
          INSERT OR REPLACE INTO note_versions (id, user_pubkey, note_id, ciphertext, nonce, created_at, server_at, key_epoch, in_storage)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id,
          pubkey,
          String(item.note_id || ''),
          item.ciphertext ?? null,
          String(item.nonce || ''),
          String(item.created_at || now),
          now,
          Number(item.key_epoch ?? 1),
          item.in_storage ? 1 : 0,
        );
        // Keep at most 50 versions per note to mirror server behavior.
        db.prepare(`
          DELETE FROM note_versions WHERE user_pubkey = ? AND note_id = ? AND id NOT IN (
            SELECT id FROM note_versions WHERE user_pubkey = ? AND note_id = ? ORDER BY server_at DESC LIMIT 50
          )
        `).run(pubkey, String(item.note_id || ''), pubkey, String(item.note_id || ''));
        const row = db.prepare(`SELECT ${selectCols.join(', ')} FROM note_versions WHERE user_pubkey = ? AND id = ?`).get(pubkey, id);
        inserted.push(normalizeRowOut(table, row));
      } else if (table === 'user_settings') {
        const existing = db.prepare('SELECT user_pubkey FROM user_settings WHERE user_pubkey = ?').get(pubkey);
        if (existing && !prefer.mergeDuplicates) {
          return sendJson(res, 409, { code: '23505', message: 'duplicate key value violates unique constraint' });
        }
        db.prepare(`
          INSERT OR REPLACE INTO user_settings (user_pubkey, ciphertext, nonce, updated_at, key_epoch)
          VALUES (?, ?, ?, ?, ?)
        `).run(
          pubkey,
          String(item.ciphertext || ''),
          String(item.nonce || ''),
          String(item.updated_at || now),
          Number(item.key_epoch ?? 1),
        );
        const row = db.prepare(`SELECT ${selectCols.join(', ')} FROM user_settings WHERE user_pubkey = ?`).get(pubkey);
        inserted.push(row);
      } else if (table === 'admin_events') {
        db.prepare('INSERT INTO admin_events (user_pubkey, event, detail, created_at) VALUES (?, ?, ?, ?)')
          .run(pubkey, String(item.event || ''), item.detail ? String(item.detail) : null, now);
        inserted.push({ user_pubkey: pubkey, event: item.event, created_at: now });
      }
    }

    if (!prefer.representation && !acceptObj) {
      return sendEmpty(res, 201);
    }
    if (acceptObj) {
      return sendJson(res, 201, inserted[0] ?? null);
    }
    return sendJson(res, 201, inserted);
  }

  if (req.method === 'PATCH') {
    const patch = await readJsonBody(req);
    const { whereSql, params } = buildWhereClause(table, pubkey, url.searchParams);
    const allowedCols = TABLE_COLUMNS[table];
    const setCols = [];
    const setParams = [];

    for (const [k, v] of Object.entries(patch)) {
      if (k === 'user_pubkey' || !allowedCols.has(k)) continue;
      setCols.push(`${k} = ?`);
      if (k === 'in_storage') setParams.push(v ? 1 : 0);
      else setParams.push(v === undefined ? null : v);
    }
    if (table === 'notes') {
      setCols.push('changed_at = ?');
      setParams.push(nextChangedAt(pubkey));
      if (patch.deleted_at) {
        setCols.push('ciphertext = NULL');
      }
    }
    if (setCols.length === 0) return sendJson(res, 200, []);

    const matchingKeys = db.prepare(`SELECT rowid FROM ${table} WHERE ${whereSql}`).all(...params).map((r) => r.rowid);
    if (matchingKeys.length === 0) {
      return prefer.representation ? sendJson(res, 200, []) : sendEmpty(res, 204);
    }

    const rowidPlaceholders = matchingKeys.map(() => '?').join(', ');
    db.prepare(`UPDATE ${table} SET ${setCols.join(', ')} WHERE rowid IN (${rowidPlaceholders})`).run(...setParams, ...matchingKeys);

    if (!prefer.representation && !acceptObj) return sendEmpty(res, 204);
    const rows = db
      .prepare(`SELECT ${selectCols.join(', ')} FROM ${table} WHERE rowid IN (${rowidPlaceholders})`)
      .all(...matchingKeys)
      .map((r) => normalizeRowOut(table, r));
    return sendJson(res, 200, acceptObj ? (rows[0] ?? null) : rows);
  }

  if (req.method === 'DELETE') {
    const { whereSql, params } = buildWhereClause(table, pubkey, url.searchParams);
    const rows = prefer.representation
      ? db.prepare(`SELECT ${selectCols.join(', ')} FROM ${table} WHERE ${whereSql}`).all(...params).map((r) => normalizeRowOut(table, r))
      : [];
    db.prepare(`DELETE FROM ${table} WHERE ${whereSql}`).run(...params);
    if (!prefer.representation) return sendEmpty(res, 204);
    return sendJson(res, 200, rows);
  }

  return sendJson(res, 405, { error: 'method_not_allowed' });
}

// ---------------------------------------------------------------------------
// Storage Handlers (/storage/v1/...)
// ---------------------------------------------------------------------------

async function handleStorage(req, res, url) {
  const authCtx = requireLinkedPubkey(req, res);
  if (!authCtx) return;
  const { pubkey } = authCtx;
  const p = url.pathname;

  if (req.method === 'POST' && p === '/storage/v1/object/list/encrypted-images') {
    const body = await readJsonBody(req);
    const limit = Math.min(Number(body.limit || 100), 1000);
    const offset = Math.max(Number(body.offset || 0), 0);
    const dir = path.join(BLOBS_DIR, pubkey);
    if (!fs.existsSync(dir)) return sendJson(res, 200, []);
    const items = fs
      .readdirSync(dir)
      .filter((name) => UUID_RE.test(name))
      .sort()
      .slice(offset, offset + limit)
      .map((name) => {
        const st = fs.statSync(path.join(dir, name));
        return {
          id: name,
          name,
          created_at: st.birthtime.toISOString(),
          updated_at: st.mtime.toISOString(),
          metadata: { size: st.size, mimetype: 'application/octet-stream' },
        };
      });
    return sendJson(res, 200, items);
  }

  if (req.method === 'DELETE' && p === '/storage/v1/object/encrypted-images') {
    const body = await readJsonBody(req);
    const prefixes = Array.isArray(body.prefixes) ? body.prefixes : [];
    const removed = [];
    for (const pref of prefixes) {
      const [owner, uuid] = String(pref).split('/');
      if (owner !== pubkey || !UUID_RE.test(uuid || '')) continue;
      const target = path.join(BLOBS_DIR, pubkey, uuid);
      if (fs.existsSync(target)) fs.rmSync(target, { force: true });
      removed.push({ name: pref });
    }
    return sendJson(res, 200, removed);
  }

  const objMatch = /^\/storage\/v1\/object\/encrypted-images\/([0-9a-f]{64})\/([0-9a-f-]+)$/.exec(p);
  if (!objMatch) {
    return sendJson(res, 404, { statusCode: '404', error: 'Not Found', message: 'Object path invalid' });
  }
  const [, reqPubkey, uuid] = objMatch;
  if (reqPubkey !== pubkey || !UUID_RE.test(uuid)) {
    return sendJson(res, 403, { statusCode: '403', error: 'Unauthorized', message: 'Forbidden' });
  }

  const userBlobDir = path.join(BLOBS_DIR, pubkey);
  const blobPath = path.join(userBlobDir, uuid);

  if (req.method === 'HEAD' || req.method === 'GET') {
    if (!fs.existsSync(blobPath)) {
      return sendJson(res, 404, { statusCode: '404', error: 'not_found', message: 'Object not found' });
    }
    const data = fs.readFileSync(blobPath);
    setCors(res);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(data.length),
      'Cache-Control': 'private, max-age=31536000, immutable',
    });
    return res.end(req.method === 'HEAD' ? undefined : data);
  }

  if (req.method === 'POST' || req.method === 'PUT') {
    const upsert = String(req.headers['x-upsert'] || '').toLowerCase() === 'true';
    if (!upsert && fs.existsSync(blobPath)) {
      return sendJson(res, 409, { statusCode: '409', error: 'Duplicate', message: 'The resource already exists' });
    }
    const raw = await readBody(req);
    fs.mkdirSync(userBlobDir, { recursive: true });
    fs.writeFileSync(blobPath, raw);
    return sendJson(res, 200, { Key: `encrypted-images/${pubkey}/${uuid}` });
  }

  return sendJson(res, 405, { error: 'method_not_allowed' });
}

// ---------------------------------------------------------------------------
// Optional Static Web App Hosting
// ---------------------------------------------------------------------------

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

function serveStaticWeb(req, res, url) {
  if (!WEB_DIST_DIR || !fs.existsSync(WEB_DIST_DIR)) {
    return sendJson(res, 404, { error: 'not_found' });
  }
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const candidate = path.resolve(WEB_DIST_DIR, '.' + rel);
  if (!candidate.startsWith(WEB_DIST_DIR)) return sendEmpty(res, 403);

  let target = candidate;
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    target = path.join(WEB_DIST_DIR, 'index.html');
  }
  if (!fs.existsSync(target)) return sendEmpty(res, 404);

  const ext = path.extname(target).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const content = fs.readFileSync(target);
  setCors(res);
  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': String(content.length),
    'X-Content-Type-Options': 'nosniff',
  });
  return res.end(req.method === 'HEAD' ? undefined : content);
}

// ---------------------------------------------------------------------------
// HTTP Server
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      return sendEmpty(res, 204);
    }
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, { ok: true, service: 'privacynotes-homelab', version: '1.0.0' });
    }
    if (url.pathname.startsWith('/auth/v1/')) {
      return await handleAuth(req, res, url);
    }
    if (url.pathname.startsWith('/functions/v1/')) {
      return await handleFunction(req, res, url);
    }
    if (url.pathname.startsWith('/rest/v1/rpc/')) {
      return await handleRpc(req, res, url);
    }
    if (url.pathname.startsWith('/rest/v1/')) {
      return await handleRestTable(req, res, url);
    }
    if (url.pathname.startsWith('/storage/v1/')) {
      return await handleStorage(req, res, url);
    }
    return serveStaticWeb(req, res, url);
  } catch (err) {
    const status = typeof err?.status === 'number' ? err.status : 500;
    console.error('[homelab-server] request error:', err);
    return sendJson(res, status, { error: 'internal_error', message: err?.message || 'Internal server error' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[homelab-server] listening on http://${HOST}:${PORT} (data: ${DATA_DIR})`);
});
