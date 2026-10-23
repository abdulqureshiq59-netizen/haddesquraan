// Posting to Instagram DIRECTLY, without Make.com and without a Meta app.
//
// Why this exists: the official route (Graph API, Make, Buffer, anything) refuses to work
// unless the Instagram account is a Business account linked to a Facebook Page, and the
// person connecting it is an admin of that Page. When the account owner cannot or will not
// set that up, nothing official can post. This module logs in the same way the phone app
// does and posts that way instead.
//
// THE RISKS, PLAINLY:
//   - This is against Instagram's Terms of Service. The account can be locked or banned.
//   - It needs the account's real username and password.
//   - Instagram changes its private API whenever it likes; this can break with no warning.
//   - Logging in from a datacenter IP (Render, any VPS) very often triggers a checkpoint.
//     IG_PROXY_URL below is there for when that happens.
//
// The session is saved so the login only happens once. On Render the disk is wiped on every
// deploy, so the session is also mirrored into the same Google Sheet that already backs up
// the WhatsApp login - otherwise every deploy would mean a fresh login, and a fresh login
// from a datacenter IP is exactly what gets accounts checkpointed.
const fs = require('fs');
const path = require('path');
const sheets = require('./sheets');
const { log } = require('./util');
const { DATA_DIR } = require('./store');

const SESSION_FILE = path.join(DATA_DIR, 'ig-session.json');
const BLOB_NAME = 'ig-session';

const user = () => String(process.env.IG_USERNAME || '').trim();
const pass = () => String(process.env.IG_PASSWORD || '').trim();

let ig = null;          // the logged-in client, kept alive between posts
let loggingIn = null;   // so two posts at once do not log in twice

function lib() {
  try {
    return require('instagram-private-api');
  } catch {
    throw new Error('instagram-private-api is not installed - run: npm install instagram-private-api');
  }
}

// ---------- session storage ----------

function readLocal() {
  try {
    return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function writeLocal(state) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SESSION_FILE, JSON.stringify(state));
  } catch (e) {
    log('Instagram: could not save the session to disk:', e.message);
  }
}

async function readBackup() {
  if (!sheets.enabled()) return null;
  try {
    const raw = await sheets.getBlob(BLOB_NAME);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    log('Instagram: could not read the session backup:', e.message);
    return null;
  }
}

async function writeBackup(state) {
  if (!sheets.enabled()) return;
  try {
    await sheets.saveBlob(BLOB_NAME, JSON.stringify(state));
  } catch (e) {
    log('Instagram: could not back up the session:', e.message);
  }
}

// The serialized state carries a "constants" block that belongs to the library version,
// not to the login. Keeping it across upgrades is what makes a restored session fail.
async function saveSession(client) {
  const state = await client.state.serialize();
  delete state.constants;
  writeLocal(state);
  await writeBackup(state);
}

async function clearSession() {
  try { fs.unlinkSync(SESSION_FILE); } catch {}
  await writeBackup('');
}

// ---------- logging in ----------

function fresh() {
  const { IgApiClient } = lib();
  const client = new IgApiClient();
  // The device fingerprint must be the SAME every time. A new device on every boot looks
  // like a new phone logging in, which is what triggers "suspicious login" checkpoints.
  client.state.generateDevice(user());
  const proxy = String(process.env.IG_PROXY_URL || '').trim();
  if (proxy) client.state.proxyUrl = proxy;
  return client;
}

async function fromSaved() {
  const saved = readLocal() || (await readBackup());
  if (!saved) return null;
  const client = fresh();
  try {
    await client.state.deserialize(saved);
    // deserialize alone proves nothing - the session may have been killed from the phone.
    // One cheap call tells us whether it is really still alive.
    await client.account.currentUser();
    log('Instagram: reusing the saved session, no login needed');
    return client;
  } catch (e) {
    log('Instagram: the saved session is no longer valid (' + e.message + '), logging in again');
    return null;
  }
}

async function loginFresh() {
  if (!user() || !pass()) {
    throw new Error('IG_USERNAME and IG_PASSWORD are not set');
  }
  const client = fresh();
  try {
    await client.account.login(user(), pass());
  } catch (e) {
    const name = e.name || '';
    if (/Checkpoint/i.test(name)) {
      throw new Error(
        'Instagram asked for a security check (checkpoint). Open the Instagram app on the phone, ' +
        'approve the login, then try again. If it keeps happening, this server\'s IP is the problem ' +
        '- set IG_PROXY_URL to a residential proxy.'
      );
    }
    if (/TwoFactor/i.test(name)) {
      throw new Error('This account has two-factor login turned on, which this method cannot pass. Turn it off, or use the official route.');
    }
    if (/IgLoginBadPassword/i.test(name)) throw new Error('Instagram refused the password');
    if (/IgLoginInvalidUser/i.test(name)) throw new Error(`Instagram does not know the username "${user()}"`);
    throw new Error(`Instagram login failed: ${e.message}`);
  }
  await saveSession(client);
  log(`Instagram: logged in as ${user()}`);
  return client;
}

async function client() {
  if (ig) return ig;
  if (loggingIn) return loggingIn;          // another post is already logging in - wait for it
  loggingIn = (async () => {
    const c = (await fromSaved()) || (await loginFresh());
    ig = c;
    return c;
  })();
  try {
    return await loggingIn;
  } finally {
    loggingIn = null;
  }
}

// ---------- posting ----------

// Why Instagram posting is off right now, in plain words (null = it is ready)
function notReady(settings) {
  if (!settings.instagramOn) return 'Instagram posting is switched off in Settings';
  if (!user() || !pass()) return 'IG_USERNAME and IG_PASSWORD are not set';
  return null;
}

const enabled = (settings) => !notReady(settings);

async function post({ caption, buffer, file }) {
  if (!buffer) throw new Error('the picture itself is needed to post it');

  // Same conversion the Make route used: JPEG, allowed aspect ratio, under 8 MB.
  // Instagram rejects PNG outright, and most of the Drive images are PNG.
  const { buffer: jpeg } = await require('./image').forInstagram(buffer);

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const c = await client();
      const res = await c.publish.photo({ file: jpeg, caption: caption || '' });
      // Posting refreshes the session cookies, so save them or the session ages out early
      await saveSession(c).catch(() => {});
      const code = res?.media?.code;
      log(`Instagram: posted "${file || 'image'}"${code ? ` (instagram.com/p/${code})` : ''}`);
      return { ok: true, id: res?.media?.pk || null, link: code ? `https://instagram.com/p/${code}` : null };
    } catch (e) {
      const dead = /login_required|challenge_required|not logged|IgLoginRequired/i.test(e.message || '') ||
                   /IgLoginRequired|IgChallenge/i.test(e.name || '');
      // A dead session is worth exactly one retry: throw it away and log in from scratch.
      if (dead && attempt === 1) {
        log('Instagram: the session was rejected mid-post, logging in again');
        ig = null;
        await clearSession();
        continue;
      }
      if (/challenge_required/i.test(e.message || '')) {
        throw new Error(
          'Instagram wants a security check. Open the Instagram app, approve the login, then try again. ' +
          'If this keeps happening on every post, set IG_PROXY_URL to a residential proxy.'
        );
      }
      if (/feedback_required|spam/i.test(e.message || '')) {
        throw new Error('Instagram blocked the post as spam. Wait a few hours and post less often.');
      }
      throw new Error(`Instagram post failed: ${e.message}`);
    }
  }
  throw new Error('Instagram post failed after re-logging in');
}

// For the dashboard: who are we actually logged in as right now
async function whoami() {
  try {
    const c = await client();
    const me = await c.account.currentUser();
    return { ok: true, username: me.username, id: String(me.pk) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

module.exports = { post, notReady, enabled, whoami, clearSession, username: user };
