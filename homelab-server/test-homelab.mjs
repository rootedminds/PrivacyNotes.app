import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  authEmailForPubkey,
  base64ToBytes,
  buildBackupPayload,
  bytesToBase64,
  bytesToHex,
  createSupabaseClient,
  decodeBackup,
  decodeZipBackup,
  decryptBlob,
  decryptNote,
  deriveAuthPassword,
  deriveDeviceId,
  deriveEncryptionKey,
  deriveSigningKey,
  encodeBackup,
  encodeZipBackup,
  encryptBlob,
  encryptJson,
  encryptNote,
  generateDeviceSecret,
  generatePhrase,
  phraseToSeed,
  signDeviceRegisterChallenge,
  signLinkChallenge,
} from '../application/packages/shared/dist/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverScript = path.join(here, 'server.mjs');
const webDistDir = path.resolve(here, '../application/packages/web/dist');

async function startTestServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pn-homelab-test-'));
  const port = 18787 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, [serverScript], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      WEB_DIST_DIR: webDistDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return { baseUrl, dataDir, child };
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  child.kill('SIGKILL');
  throw new Error('Homelab server failed to start in time');
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
    removeItem: (k) => { map.delete(k); },
  };
}

test('homelab server full e2e: auth, multi-device sync, blobs, isolation, and .pnbackup portability', async () => {
  const { baseUrl, dataDir, child } = await startTestServer();
  try {
    // 1. Health & static web dist serving
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /<!doctype html>/i);

    // 2. Device 1 onboarding: anonymous signup + link-pubkey + refresh + register-device
    const phrase = generatePhrase(12);
    const seed = phraseToSeed(phrase);
    const { publicKey, privateKey } = await deriveSigningKey(seed);
    const pubkey = bytesToHex(publicKey);
    const encKey = deriveEncryptionKey(seed);
    const authPassword = deriveAuthPassword(seed);

    const client1 = createSupabaseClient(baseUrl, 'homelab-anon-key', {
      storage: makeMemoryStorage(),
      persistSession: true,
    });

    const anon = await client1.auth.signInAnonymously();
    assert.equal(anon.error, null);
    const uid1 = anon.data.session.user.id;
    const tok1 = anon.data.session.access_token;

    const stampRes = await client1.functions.invoke('link-pubkey', {
      headers: { Authorization: `Bearer ${tok1}` },
      body: { op: 'link-stamp' },
    });
    assert.equal(stampRes.error, null);
    const linkSig = await signLinkChallenge(privateKey, uid1, {
      stamp: stampRes.data.stamp,
      authPassword,
    });
    const linkRes = await client1.functions.invoke('link-pubkey', {
      headers: { Authorization: `Bearer ${tok1}` },
      body: {
        pubkey,
        signature: bytesToHex(linkSig),
        stamp: stampRes.data.stamp,
        authPassword,
      },
    });
    assert.equal(linkRes.error, null);

    const refreshed = await client1.auth.refreshSession();
    assert.equal(refreshed.error, null);
    assert.equal(refreshed.data.session.user.app_metadata.pubkey, pubkey);
    const linkedTok1 = refreshed.data.session.access_token;

    const dev1Id = deriveDeviceId(pubkey, generateDeviceSecret());
    const devStampRes = await client1.functions.invoke('register-device', {
      headers: { Authorization: `Bearer ${linkedTok1}` },
      body: { action: 'stamp' },
    });
    assert.equal(devStampRes.error, null);
    const devSig = await signDeviceRegisterChallenge(privateKey, uid1, dev1Id, {
      stamp: devStampRes.data.stamp,
      reactivate: null,
    });
    const reg1 = await client1.functions.invoke('register-device', {
      headers: { Authorization: `Bearer ${linkedTok1}` },
      body: {
        device_id: dev1Id,
        device_name: 'Homelab Browser',
        platform: 'web',
        app_version: '0.991.1',
        signature: bytesToHex(devSig),
        stamp: devStampRes.data.stamp,
      },
    });
    assert.equal(reg1.error, null);
    assert.equal(reg1.data.is_pro, true);

    // 3. Push encrypted note + settings + encrypted blob from Device 1
    const noteId = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    const payload = {
      title: 'Homelab Secret Note',
      body: 'Zero-cloud private note',
      tags: ['homelab', 'privacy'],
      trashed: false,
      starred: true,
      type: 'note',
      locked: false,
      pinProtected: false,
      folderId: null,
      archived: false,
    };
    const sealed = encryptNote(payload, encKey, { id: noteId, pubkey });
    const ins = await client1.from('notes').insert({
      id: noteId,
      user_pubkey: pubkey,
      ciphertext: bytesToBase64(sealed.ciphertext),
      nonce: bytesToBase64(sealed.nonce),
      created_at: nowIso,
      updated_at: nowIso,
      key_epoch: 1,
      client_bind: 1,
    });
    assert.equal(ins.error, null);

    // Verify server SQLite stores ciphertext only (no plaintext words).
    const rawDb = fs.readFileSync(path.join(dataDir, 'homelab.db'));
    assert.equal(rawDb.includes(Buffer.from('Homelab Secret Note')), false);
    assert.equal(rawDb.includes(Buffer.from('Zero-cloud private note')), false);

    // Encrypted settings
    const settingsEnc = encryptJson({ theme: 'dark', settingsRev: 1 }, encKey);
    const settingsIns = await client1.from('user_settings').insert({
      user_pubkey: pubkey,
      ciphertext: bytesToBase64(settingsEnc.ciphertext),
      nonce: bytesToBase64(settingsEnc.nonce),
      updated_at: nowIso,
      key_epoch: 1,
    });
    assert.equal(settingsIns.error, null);

    // Encrypted blob
    const blobUuid = crypto.randomUUID();
    const rawAttachment = new TextEncoder().encode('Encrypted homelab attachment bytes');
    const sealedBlob = encryptBlob(rawAttachment, encKey);
    const up = await client1.storage.from('encrypted-images').upload(`${pubkey}/${blobUuid}`, sealedBlob, {
      contentType: 'application/octet-stream',
      upsert: false,
    });
    assert.equal(up.error, null);

    const existsRpc = await client1.rpc('blob_exists', { p_uuid: blobUuid });
    assert.equal(existsRpc.error, null);
    assert.equal(existsRpc.data.in_supabase, true);

    // 4. Device 2 (e.g. Android app) signs in with the SAME phrase via password grant and pulls everything
    const client2 = createSupabaseClient(baseUrl, 'homelab-anon-key', {
      storage: makeMemoryStorage(),
      persistSession: true,
    });
    const pwLogin = await client2.auth.signInWithPassword({
      email: authEmailForPubkey(pubkey),
      password: authPassword,
    });
    assert.equal(pwLogin.error, null);
    assert.equal(pwLogin.data.session.user.app_metadata.pubkey, pubkey);

    const dev2Id = deriveDeviceId(pubkey, generateDeviceSecret());
    const dev2Stamp = await client2.functions.invoke('register-device', {
      headers: { Authorization: `Bearer ${pwLogin.data.session.access_token}` },
      body: { action: 'stamp' },
    });
    const dev2Sig = await signDeviceRegisterChallenge(privateKey, pwLogin.data.session.user.id, dev2Id, {
      stamp: dev2Stamp.data.stamp,
      reactivate: null,
    });
    const reg2 = await client2.functions.invoke('register-device', {
      headers: { Authorization: `Bearer ${pwLogin.data.session.access_token}` },
      body: {
        device_id: dev2Id,
        device_name: 'Android Phone',
        platform: 'android',
        app_version: '0.991.1',
        signature: bytesToHex(dev2Sig),
        stamp: dev2Stamp.data.stamp,
      },
    });
    assert.equal(reg2.error, null);

    const tick = await client2.rpc('sync_tick', {
      p_device_id: dev2Id,
      p_notes_at: null,
      p_notes_id: null,
      p_app_version: '0.991.1',
    });
    assert.equal(tick.error, null);
    assert.equal(tick.data.status, 'ok');
    assert.equal(tick.data.notes_changed, true);

    const mfaRes = await client2.rpc('mfa_status');
    assert.equal(mfaRes.error, null);
    assert.equal(mfaRes.data.available, true);
    assert.equal(mfaRes.data.satisfied, true);

    const ringRes = await client2.rpc('account_key_ring');
    assert.equal(ringRes.error, null);
    assert.equal(ringRes.data.epoch, 1);

    const dmsRes = await client2.rpc('dms_check');
    assert.equal(dmsRes.error, null);
    assert.equal(dmsRes.data.wipe_gen, 0);

    const acctRes = await client2.rpc('account_status');
    assert.equal(acctRes.error, null);
    assert.equal(acctRes.data.custodial, false);

    const pulled = await client2
      .from('notes')
      .select('*')
      .eq('user_pubkey', pubkey)
      .gt('changed_at', '1970-01-01T00:00:00Z')
      .order('changed_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(100);
    assert.equal(pulled.error, null);
    assert.equal(pulled.data.length, 1);

    const dec = decryptNote(
      base64ToBytes(pulled.data[0].ciphertext),
      base64ToBytes(pulled.data[0].nonce),
      encKey,
    );
    assert.equal(dec.title, 'Homelab Secret Note');
    assert.equal(dec.body, 'Zero-cloud private note');

    const dl = await client2.storage.from('encrypted-images').download(`${pubkey}/${blobUuid}`);
    assert.equal(dl.error, null);
    const dlBytes = new Uint8Array(await dl.data.arrayBuffer());
    const decBlob = decryptBlob(dlBytes, encKey);
    assert.equal(new TextDecoder().decode(decBlob), 'Encrypted homelab attachment bytes');

    // 5. Cross-account isolation check (different phrase cannot read Device 1's note or blob)
    const otherPhrase = generatePhrase(12);
    const otherSeed = phraseToSeed(otherPhrase);
    const otherKeys = await deriveSigningKey(otherSeed);
    const otherPubkey = bytesToHex(otherKeys.publicKey);
    const clientOther = createSupabaseClient(baseUrl, 'homelab-anon-key', {
      storage: makeMemoryStorage(),
      persistSession: true,
    });
    const otherAnon = await clientOther.auth.signInAnonymously();
    const otherStamp = await clientOther.functions.invoke('link-pubkey', {
      headers: { Authorization: `Bearer ${otherAnon.data.session.access_token}` },
      body: { op: 'link-stamp' },
    });
    const otherSig = await signLinkChallenge(otherKeys.privateKey, otherAnon.data.session.user.id, {
      stamp: otherStamp.data.stamp,
      authPassword: deriveAuthPassword(otherSeed),
    });
    await clientOther.functions.invoke('link-pubkey', {
      headers: { Authorization: `Bearer ${otherAnon.data.session.access_token}` },
      body: {
        pubkey: otherPubkey,
        signature: bytesToHex(otherSig),
        stamp: otherStamp.data.stamp,
        authPassword: deriveAuthPassword(otherSeed),
      },
    });
    await clientOther.auth.refreshSession();
    const crossRead = await clientOther.from('notes').select('*').eq('id', noteId);
    assert.equal(crossRead.error, null);
    assert.equal(crossRead.data.length, 0);
    const crossBlob = await clientOther.storage.from('encrypted-images').download(`${pubkey}/${blobUuid}`);
    assert.notEqual(crossBlob.error, null);

    // 6. .pnbackup & .pnbackupz portability check
    const backupPayload = buildBackupPayload([{
      id: noteId,
      title: dec.title,
      body: dec.body,
      tags: dec.tags,
      createdAt: nowIso,
      updatedAt: nowIso,
      starred: 1,
      trashed: 0,
      locked: 0,
      pinProtected: 0,
      type: 'note',
      folderId: null,
    }]);
    const pnbackupBytes = encodeBackup(backupPayload, encKey);
    const decodedBackup = decodeBackup(pnbackupBytes, encKey);
    assert.equal(decodedBackup.notes[0].title, 'Homelab Secret Note');

    const pnbackupzBytes = encodeZipBackup(rawAttachment, encKey);
    const decodedZip = decodeZipBackup(pnbackupzBytes, encKey);
    assert.equal(new TextDecoder().decode(decodedZip), 'Encrypted homelab attachment bytes');
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
