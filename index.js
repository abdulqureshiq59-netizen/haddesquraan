// Quran & Hadees daily WhatsApp poster - entry point (dashboard + bot)
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// Load .env from the folder you ran the command in, or from the folder this file lives in.
// On Windows, Notepad often saves it as ".env.txt" - that is caught below.
const envInfo = { file: null, problem: null };
{
  const candidates = [path.join(process.cwd(), '.env'), path.join(__dirname, '.env')];
  const found = candidates.find((f) => fs.existsSync(f));
  if (found) {
    require('dotenv').config({ path: found });
    envInfo.file = found;
  } else {
    require('dotenv').config();

    // On Render (and any host) there is no .env file - the values are set as environment
    // variables instead. That is completely normal, so don't scare anyone with an error.
    const fromHost = ['QURAN_FOLDER_ID', 'GOOGLE_SERVICE_ACCOUNT_JSON', 'SHEETS_WEBAPP_URL', 'DASHBOARD_PASSWORD']
      .some((k) => process.env[k]);
    if (fromHost) {
      envInfo.file = 'environment variables (no .env file needed)';
      envInfo.fromHost = true;
    }

    const wrong = envInfo.file ? null : [
      ['.env.txt', 'Windows saved it as ".env.txt". Rename it to exactly ".env" (turn on "File name extensions" in Explorer first).'],
      ['.env.example', 'You still have ".env.example". Rename/copy it to exactly ".env".'],
      ['env', 'The file is named "env". Rename it to ".env" - with the dot in front.'],
    ].find(([n]) => fs.existsSync(path.join(__dirname, n)) || fs.existsSync(path.join(process.cwd(), n)));
    if (!envInfo.file) {
      envInfo.problem = wrong ? wrong[1] : 'No .env file found next to index.js. Create one (copy .env.example).';
    }
  }
}

const express = require('express');

const store = require('./src/store');
const sheets = require('./src/sheets');
const waAuth = require('./src/waAuth');
const wa = require('./src/whatsapp');
const drive = require('./src/drive');
const bot = require('./src/bot');
const social = require('./src/social');
const tunnel = require('./src/tunnel');
const image = require('./src/image');
const keepAlive = require('./src/keepAlive');
const { log, quietNoise, digits, nowParts, parseHHMM } = require('./src/util');
quietNoise();

const PORT = Number(process.env.PORT || 3000);
const USER = process.env.DASHBOARD_USER || 'admin';
const PASS = process.env.DASHBOARD_PASSWORD || '';

const app = express();
app.use(express.json({ limit: '100kb' }));

app.get('/health', (req, res) => res.send('ok')); // for uptime pings (keeps Render awake)
app.get('/ping', (req, res) => {
  res.json({
    ok: true,
    service: 'quran-hadees-bot',
    now: new Date().toISOString(),
    uptimeSec: Math.floor(process.uptime()),
    whatsapp: wa.status.state,
    keepAlive: keepAlive.status(),
  });
});

// ---------- public image link (no password - Instagram has to be able to download it) ----------
// /img/<drive file id>.<signature>.jpg   The signature is made from IMG_SECRET, so the
// address cannot be guessed and only images this bot posted can be opened.
const imgCache = new Map(); // fileId -> { buf, at }
const IMG_CACHE_MS = 6 * 60 * 60 * 1000;

app.use('/img', async (req, res, next) => {
  if (req.method !== 'GET') return next();
  const tail = String(req.path || '').replace(/^\/img/, '').replace(/^\//, '');
  const m = /^(.+)\.([a-f0-9]{12})\.jpg$/i.exec(decodeURIComponent(tail));
  if (!m) return res.status(404).send('Not found');
  const [, fileId, sig] = m;
  try {
    if (!social.verify(fileId, sig)) return res.status(404).send('Not found');
    const hit = imgCache.get(fileId);
    let buf = hit && Date.now() - hit.at < IMG_CACHE_MS ? hit.buf : null;
    if (!buf) {
      const st = store.get();
      const raw = await drive.download(fileId, st.settings.driveSource);
      ({ buffer: buf } = await image.forInstagram(raw));
      imgCache.set(fileId, { buf, at: Date.now() });
      if (imgCache.size > 20) imgCache.delete(imgCache.keys().next().value);
    }
    res.set('Content-Type', 'image/jpeg');
    res.set('Content-Length', String(buf.length));
    res.set('Cache-Control', 'public, max-age=86400');
    res.send(buf);
  } catch (e) {
    log('Image link failed:', e.message);
    res.status(500).send('Could not prepare the image');
  }
});

// ---------- login ----------
const same = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const COOKIE = 'qh_session';
const sessionToken = () => crypto.createHmac('sha256', String(PASS) + '|' + String(USER)).update('qh-v1').digest('hex');

function signedIn(req) {
  if (!PASS) return true;
  const raw = req.headers.cookie || '';
  const hit = raw.split(';').map((c) => c.trim()).find((c) => c.startsWith(COOKIE + '='));
  if (hit && same(hit.slice(COOKIE.length + 1), sessionToken())) return true;
  // Basic auth still works, so curl / uptime checks keep working
  const [type, value] = (req.headers.authorization || '').split(' ');
  if (type === 'Basic' && value) {
    const [u, ...p] = Buffer.from(value, 'base64').toString().split(':');
    if (same(u, USER) && same(p.join(':'), PASS)) return true;
  }
  return false;
}

app.post('/api/login', (req, res) => {
  const { user, password } = req.body || {};
  if (!PASS || (same(user || USER, USER) && same(password || '', PASS))) {
    res.setHeader('Set-Cookie', `${COOKIE}=${sessionToken()}; Path=/; Max-Age=${60 * 60 * 24 * 30}; HttpOnly; SameSite=Lax`);
    return res.json({ ok: true });
  }
  res.status(401).json({ ok: false, error: 'Wrong user name or password' });
});

app.post('/api/signout', (req, res) => {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
  res.json({ ok: true });
});

app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));

app.use((req, res, next) => {
  if (signedIn(req)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ ok: false, error: 'Please sign in again' });
  res.redirect('/login');
});

app.use(express.static(path.join(__dirname, 'public')));

const wrap = (fn) => async (req, res) => {
  try {
    res.json({ ok: true, ...(await fn(req, res)) });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
};

async function setupSteps() {
  const st = store.get();
  const s = st.settings;
  const key = drive.serviceAccountEmail();

  // Check the folders can actually be READ, not just that the IDs are filled in
  const srcLabel = s.driveSource === 'script' ? 'your own Google account' : 'the service account';
  let folders = { done: false, detail: 'Paste both Drive folder links below and press Save folders' };
  if (s.quranFolder && s.hadeesFolder) {
    try {
      const stats = await bot.driveStats();
      const bad = stats.filter((f) => f.error);
      const empty = stats.filter((f) => !f.error && f.total === 0);
      if (bad.length) {
        folders.detail = s.driveSource === 'script'
          ? `${bad.map((f) => f.label).join(' and ')} folder: your own Google account cannot open it.`
          : `${bad.map((f) => f.label).join(' and ')} folder: no access yet. Either share it with ${key || 'the key email'} as Viewer, or switch "Read images using" to your own Google account.`;
      } else if (empty.length) {
        folders.detail = `${empty.map((f) => f.label).join(' and ')} folder is shared but has no images in it.`;
      } else {
        folders.done = true;
        folders.detail = stats.map((f) => `${f.label}: ${f.total} images (${f.left} not posted yet)`).join(' · ') + ` — read using ${srcLabel}`;
      }
    } catch (e) {
      folders.detail = e.message;
    }
  }

  return [
    { id: 'env', title: envInfo.fromHost ? 'Settings loaded from the host' : envInfo.file ? 'Settings file (.env) loaded' : '.env file NOT loaded',
      done: !!envInfo.file, detail: envInfo.file || envInfo.problem },
    { id: 'key', title: s.driveSource === 'script' ? 'Reading Drive as your own account' : 'Google key loaded',
      done: s.driveSource === 'script' ? sheets.enabled() : !!key,
      detail: s.driveSource === 'script'
        ? 'Images are read through your Apps Script, so folders shared with your own Google account work'
        : (key ? 'Sharing email: ' + key : 'Put service-account.json next to index.js, or set GOOGLE_SERVICE_ACCOUNT_JSON') },
    { id: 'folders', title: folders.done ? 'Drive folders readable' : 'Drive folders not readable yet', done: folders.done, detail: folders.detail },
    { id: 'whatsapp', title: 'WhatsApp linked', done: wa.isConnected(),
      detail: 'Scan the QR or use a pairing code' },
    { id: 'group', title: 'LIVE group chosen', done: !!s.targetJid,
      detail: 'Press Load groups, then Set LIVE on the right group' },
    { id: 'backup', title: (sheets.enabled() && sheets.status.lastOkAt && !sheets.status.lastError) ? 'Google Sheet backup working' : 'Google Sheet backup not working yet', done: !!(sheets.enabled() && sheets.status.lastOkAt && !sheets.status.lastError),
      detail: !sheets.enabled() ? 'Set SHEETS_WEBAPP_URL and SHEETS_WEBAPP_SECRET in .env'
        : sheets.status.lastError ? sheets.status.lastError
        : sheets.status.info ? `Saving into sheet "${sheets.status.info.sheetName}"`
        : 'Press Check connection to see which sheet it writes to' },
  ];
}

app.get('/api/status', wrap(async () => {
  const st = store.get();
  if (!st) {
    return {
      starting: true,
      whatsapp: wa.status,
      setup: [], history: [],
      envFile: envInfo.file, envProblem: envInfo.problem,
      serviceAccountEmail: drive.serviceAccountEmail(),
      nextRun: { text: 'starting…' },
      settings: {}, lastDate: {}, sentCount: { quran: 0, hadees: 0 }, test: {},
      keepAlive: keepAlive.status(),
      backup: { enabled: sheets.enabled(), blocked: false, lastError: sheets.status.lastError },
    };
  }
  return {
    setup: await setupSteps(),
    envFile: envInfo.file,
    envProblem: envInfo.problem,
    serviceAccountEmail: drive.serviceAccountEmail(),
    whatsapp: wa.status,
    settings: st.settings,
    now: nowParts(st.settings.timezone).label,
    nextRun: bot.nextRun(),
    busy: bot.isBusy(),
    lastDate: st.lastDate,
    sentCount: { quran: st.sent.quran.length, hadees: st.sent.hadees.length },
    test: { count: st.test.count, lastAt: st.test.lastAt },
    instagram: {
      on: !!st.settings.instagramOn,
      ready: social.enabled(st.settings),
      why: social.notReady(st.settings),
      mode: social.direct() ? 'direct' : 'make',
      bridge: social.direct()
        ? (process.env.IG_USERNAME ? `posting directly as @${process.env.IG_USERNAME}` : 'IG_USERNAME is not set')
        : (social.webhookUrl() ? 'Make.com webhook is set' : 'not set'),
      publicUrl: social.publicBase() || null,
    },
    keepAlive: keepAlive.status(),
    backup: {
      enabled: sheets.enabled(),
      blocked: store.isBlocked(),
      stateRestoredFrom: store.backupInfo.restoredFrom,
      stateLastBackupAt: store.backupInfo.lastMirrorAt,
      sessionRestored: waAuth.info.restored,
      sessionLastBackupAt: waAuth.info.lastBackupAt,
      lastOkAt: sheets.status.lastOkAt,
      lastError: sheets.status.lastError,
      lastErrorAt: sheets.status.lastErrorAt,
      info: sheets.status.info,
    },
    history: st.history.slice(0, 50),
  };
}));

app.get('/api/drive', wrap(async (req) => ({ folders: await bot.driveStats(req.query.refresh === '1') })));

app.get('/api/groups', wrap(async () => ({ groups: await wa.listGroups() })));

// Try any folder link without saving it - proves whether sharing is the problem
app.post('/api/check-folder', wrap(async (req) => {
  const id = drive.folderIdFrom(req.body.folder);
  if (!id) throw new Error('Paste a Google Drive folder link first');
  const source = drive.SOURCES.includes(req.body.source) ? req.body.source : store.get().settings.driveSource;
  sheets.clearListCache(); // always ask Google fresh when you press Check
  const { name, files } = await drive.listFolder(id, source);
  return { id, name, source, images: files.length, sample: files.slice(0, 3).map((f) => f.name) };
}));

app.post('/api/pair', wrap(async (req) => ({ code: await wa.requestPairingCode(req.body.phone) })));
app.post('/api/new-qr', wrap(async () => { await wa.newQr(); return {}; }));

app.post('/api/logout', wrap(async () => { await wa.logout(); return {}; }));
app.post('/api/reconnect', wrap(async () => { await wa.reconnect(); return {}; }));
app.post('/api/restore-session', wrap(async () => await wa.restoreSession()));
app.post('/api/ping-now', wrap(async () => ({ keepAlive: await keepAlive.pingNow() })));

app.post('/api/target', wrap(async (req) => {
  const { kind, id, name } = req.body; // kind: live | test
  if (!/@g\.us$/.test(id || '')) throw new Error('Invalid group id');
  const s = store.get().settings;
  if (kind === 'test') Object.assign(s, { testTargetJid: id, testTargetName: name || '' });
  else Object.assign(s, { targetJid: id, targetName: name || '' });
  store.save();
  return { settings: s };
}));

app.post('/api/settings', wrap(async (req) => {
  const b = req.body || {};
  const s = store.get().settings;
  const next = { ...s };
  if (b.postTime !== undefined) { parseHHMM(b.postTime); next.postTime = b.postTime.trim().padStart(5, '0'); }
  for (const [field, label] of [['quranFolder', 'Quran'], ['hadeesFolder', 'Hadees']]) {
    if (b[field] !== undefined) {
      const id = drive.folderIdFrom(b[field]);
      if (id && !/^[a-zA-Z0-9_-]{5,}$/.test(id)) {
        throw new Error(`That does not look like a ${label} folder link or ID. Copy the folder's link from Google Drive and paste the whole thing.`);
      }
      next[field] = id;
    }
  }
  if (b.driveSource !== undefined) {
    if (!drive.SOURCES.includes(b.driveSource)) throw new Error('Invalid Drive source');
    if (b.driveSource === 'script' && !sheets.enabled()) throw new Error('Set SHEETS_WEBAPP_URL in .env first - reading Drive as yourself goes through the Apps Script');
    next.driveSource = b.driveSource;
  }
  if (b.pickOrder !== undefined) {
    if (!['name', 'created', 'random'].includes(b.pickOrder)) throw new Error('Invalid pick order');
    next.pickOrder = b.pickOrder;
  }
  if (b.quranCaption !== undefined) next.quranCaption = String(b.quranCaption).slice(0, 1000);
  if (b.hadeesCaption !== undefined) next.hadeesCaption = String(b.hadeesCaption).slice(0, 1000);
  if (b.adminNumber !== undefined) next.adminNumber = digits(b.adminNumber);
  if (b.instagramOn !== undefined) {
    if (b.instagramOn && !social.direct()) {
      if (!social.webhookUrl()) throw new Error('Set SOCIAL_WEBHOOK_URL first - that is the Make.com webhook address');
      if (!social.publicBase()) throw new Error('Set PUBLIC_URL first - Instagram needs a public link to the image');
    }
    // IG_MODE=direct posts the picture itself, so there is no webhook and no public link
    // to check - only the username and password, which notReady() already looks at.
    if (b.instagramOn && social.direct() && !process.env.IG_USERNAME) {
      throw new Error('Set IG_USERNAME and IG_PASSWORD first - direct posting logs in with them');
    }
    next.instagramOn = !!b.instagramOn;
  }
  if (b.instagramCaption !== undefined) next.instagramCaption = String(b.instagramCaption).slice(0, 2200);
  if (b.testIntervalMin !== undefined) {
    const n = Number(b.testIntervalMin);
    if (!Number.isInteger(n) || n < 1 || n > 60) throw new Error('Test interval must be 1-60 minutes');
    next.testIntervalMin = n;
  }
  if (b.testMaxPosts !== undefined) {
    const n = Number(b.testMaxPosts);
    if (!Number.isInteger(n) || n < 1 || n > 200) throw new Error('Max test posts must be 1-200');
    next.testMaxPosts = n;
  }
  if (b.paused !== undefined) next.paused = !!b.paused;
  if (b.liveRepeat !== undefined) {
    if (b.liveRepeat && !next.targetJid) throw new Error('Choose the LIVE group first');
    if (b.liveRepeat && !s.liveRepeat) Object.assign(store.get().test, { lastAt: 0, count: 0 });
    next.liveRepeat = !!b.liveRepeat;
    if (next.liveRepeat) next.testMode = false;
  }
  if (b.testMode !== undefined) {
    if (b.testMode && !next.testTargetJid) throw new Error('Choose a TEST group first (Groups section)');
    if (b.testMode && !s.testMode) Object.assign(store.get().test, { lastAt: 0, count: 0 });
    next.testMode = !!b.testMode;
    if (next.testMode) next.liveRepeat = false;
  }
  const refresh = s.driveSource !== next.driveSource || s.quranFolder !== next.quranFolder || s.hadeesFolder !== next.hadeesFolder;
  Object.assign(s, next);
  store.save();
  if (refresh) bot.clearStatsCache();
  return { settings: s };
}));

app.post('/api/send', wrap(async (req) => {
  const mode = req.body.mode; // manual | self | test
  if (!['manual', 'self', 'test'].includes(mode)) throw new Error('Invalid mode');
  return { results: await bot.postPair(mode) };
}));

app.post('/api/reset-test', wrap(async () => {
  Object.assign(store.get().test, { sent: { quran: [], hadees: [] }, lastAt: 0, count: 0 });
  store.save();
  return {};
}));

app.post('/api/sheet-check', wrap(async () => {
  if (!sheets.enabled()) throw new Error('SHEETS_WEBAPP_URL is not set in .env');
  const info = await sheets.getInfo();
  return { info };
}));

app.post('/api/backup-now', wrap(async () => {
  if (!sheets.enabled()) throw new Error('SHEETS_WEBAPP_URL is not set');
  await sheets.ping();
  store.save();
  await store.flush();
  await waAuth.flush({ force: true });
  return {};
}));

let httpServer = null;
let shuttingDown = false;

async function main() {
  if (envInfo.fromHost) log('Settings: taken from environment variables');
  else if (envInfo.file) log(`Settings file: ${envInfo.file}`);
  else log(`!!! .env NOT LOADED - ${envInfo.problem}`);
  if (!drive.serviceAccountEmail()) log('WARNING: no Google key found - set GOOGLE_SERVICE_ACCOUNT_JSON or add service-account.json');
  if (!PASS) log('WARNING: DASHBOARD_PASSWORD is not set - the dashboard is open to anyone with the link');

  // Open the dashboard straight away so health checks pass while storage loads
  httpServer = app.listen(PORT, () => log(`Dashboard running on http://localhost:${PORT}`));
  keepAlive.start(PORT);

  // Running on your own PC with Instagram switched on? Then a public address is needed,
  // because Instagram downloads the picture itself. On Render this is skipped.
  if (!process.env.PUBLIC_URL && !process.env.RENDER_EXTERNAL_URL && String(process.env.AUTO_TUNNEL || '') !== 'false') {
    tunnel.start(PORT).catch((e) => log('Tunnel could not be opened:', e.message));
  }

  const r = await store.init();
  log(`State: ${r}`);

  // Never start WhatsApp before persistent session storage finishes loading
  const w = await waAuth.init({ shouldAbort: () => shuttingDown });
  log(`WhatsApp session storage: ${w}`);
  if (shuttingDown) return;

  await wa.boot();
  if (shuttingDown) return;
  bot.startScheduler();
}

async function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${sig} received - stopping HTTP traffic, detaching WhatsApp, and flushing session storage`);
  keepAlive.stop();
  bot.stopScheduler();
  tunnel.stop();

  const t = setTimeout(() => process.exit(0), 20000);
  t.unref?.();
  try {
    if (httpServer) {
      await new Promise((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeIdleConnections?.();
        setTimeout(resolve, 2000);
      });
    }
    await wa.stop();
    await store.flush();
    await waAuth.flush();
  } catch (e) {
    log('Graceful shutdown error:', e.message);
  }
  clearTimeout(t);
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => log('Unhandled rejection:', e?.message || e));

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
