'use strict';
// Notifications on the phone for the panel's app (Web Push, the standard built into Chrome, Safari and Firefox).
// The app, once it is allowed to, gives the server an address at the browser's push service (Google, Apple, Mozilla); the server
// posts an encrypted message there and the phone shows it, even with the app closed.
// No library: the message is encrypted as RFC 8291 asks (aes128gcm) and signed with the site's own key pair (VAPID, RFC 8292).
const crypto = require('crypto');
const store = require('./store');

const b64u = (b) => Buffer.from(b).toString('base64url');
const fromB64u = (s) => Buffer.from(String(s || ''), 'base64url');

// the site's key pair: made once and kept with the other secrets (a new pair would cut off every phone that subscribed)
function keys() {
  const sec = store.secrets();
  if (sec.push && sec.push.publicKey && sec.push.privateKey) return sec.push;
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  sec.push = { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) };
  store.saveSecrets(sec);
  return sec.push;
}

// the signed pass that tells the push service who is sending (valid for 12 hours, for that push service only)
function vapid(endpoint, subject, k) {
  const pub = fromB64u(k.publicKey);
  const key = crypto.createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: k.privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) } });
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }));
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + body), { key, dsaEncoding: 'ieee-p1363' });
  return head + '.' + body + '.' + b64u(sig);
}

// RFC 8291: the message, readable only by that phone. `fixed` (the sender's one-time key and the salt) exists for the tests.
function encrypt(sub, text, fixed) {
  const clientPub = fromB64u(sub.keys.p256dh), auth = fromB64u(sub.keys.auth);
  if (clientPub.length !== 65 || auth.length < 16) throw new Error('abonament de notificări incomplet');
  const ecdh = crypto.createECDH('prime256v1');
  if (fixed && fixed.privateKey) ecdh.setPrivateKey(fixed.privateKey); else ecdh.generateKeys();
  const serverPub = ecdh.getPublicKey(), secret = ecdh.computeSecret(clientPub), salt = (fixed && fixed.salt) || crypto.randomBytes(16);
  const hkdf = (s, ikm, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, info, len));
  const ikm = hkdf(auth, secret, Buffer.concat([Buffer.from('WebPush: info\0'), clientPub, serverPub]), 32);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const data = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(text, 'utf8'), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  return Buffer.concat([salt, Buffer.from([0, 0, 16, 0]), Buffer.from([serverPub.length]), serverPub, data]);   // record size 4096
}

const subs = () => store.read('push', []);
const validSub = (s) => !!(s && /^https:\/\//.test(s.endpoint || '') && s.keys && s.keys.p256dh && s.keys.auth);

function subscribe(sub, device) {
  if (!validSub(sub)) throw new Error('Telefonul nu a trimis un abonament valid pentru notificări.');
  const list = subs().filter((x) => x.endpoint !== sub.endpoint);
  list.push({ endpoint: String(sub.endpoint).slice(0, 1000), keys: { p256dh: String(sub.keys.p256dh).slice(0, 200), auth: String(sub.keys.auth).slice(0, 100) }, device: String(device || '').slice(0, 200), addedAt: new Date().toISOString() });
  store.write('push', list.slice(-20));
}
function unsubscribe(endpoint) { store.write('push', subs().filter((x) => x.endpoint !== endpoint)); }
const has = (endpoint) => subs().some((x) => x.endpoint === endpoint);

// one message to one phone. Resolves to 'ok', 'gone' (the phone no longer wants them: forget it) or throws with the reason.
async function sendOne(sub, msg, subject) {
  const k = keys();
  let res;
  try {
    res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high', Authorization: 'vapid t=' + vapid(sub.endpoint, subject, k) + ', k=' + k.publicKey },
      body: encrypt(sub, JSON.stringify(msg)),
      signal: AbortSignal.timeout(15000)
    });
  } catch (e) { throw new Error('serviciul de notificări nu răspunde (' + (e.name === 'TimeoutError' ? 'timpul a expirat' : 'rețea indisponibilă') + ')'); }
  if (res.status === 404 || res.status === 410) return 'gone';
  if (!res.ok) { let t = ''; try { t = (await res.text()).replace(/\s+/g, ' ').slice(0, 160); } catch (e) {} throw new Error('serviciul de notificări a răspuns cu eroarea ' + res.status + (t ? ' (' + t + ')' : '')); }
  return 'ok';
}

// a message to every phone that asked for notifications; never throws (a notification must not break an order)
async function notify(msg, subject, only) {
  const list = subs().filter((x) => !only || x.endpoint === only);
  const out = { sent: 0, failed: 0, error: '' }, gone = [];
  await Promise.all(list.map(async (s) => {
    try { if ((await sendOne(s, msg, subject)) === 'gone') gone.push(s.endpoint); else out.sent++; }
    catch (e) { out.failed++; out.error = e.message; console.error('notificare:', e.message); }
  }));
  if (gone.length) store.write('push', subs().filter((x) => !gone.includes(x.endpoint)));
  return out;
}

module.exports = { keys, vapid, encrypt, subscribe, unsubscribe, has, notify, count: () => subs().length };
