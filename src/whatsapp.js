// WhatsApp connection (Baileys) backed by persistent remote auth (waAuth),
// zero-downtime deploy handover, stale-socket guards, and a 60s connect watchdog.
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const pino = require('pino');
const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  jidNormalizedUser,
} = require('@whiskeysockets/baileys');
const defaultWaAuth = require('./waAuth');
const { DATA_DIR } = require('./store');
const { log, sleep, digits } = require('./util');

const SENT_FILE = path.join(DATA_DIR, 'sent-messages.json');

// WhatsApp asks the sender to send a message AGAIN when a member's phone could not read it
// ("retry receipt"). Keeping recent outgoing messages lets us answer retry receipts.
const sentStore = new Map();
function loadSent() {
  try {
    for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(SENT_FILE, 'utf8')))) sentStore.set(k, v);
  } catch {}
}
function rememberSent(msg) {
  if (!msg?.key?.id || !msg.message) return;
  sentStore.set(msg.key.id, msg.message);
  while (sentStore.size > 100) sentStore.delete(sentStore.keys().next().value);
  try {
    fs.mkdirSync(path.dirname(SENT_FILE), { recursive: true });
    fs.writeFileSync(SENT_FILE, JSON.stringify(Object.fromEntries(sentStore)));
  } catch {}
}

const keyRefreshed = new Map();
const KEY_REFRESH_MS = 30 * 60 * 1000;

async function refreshSenderKey(jid, force = false) {
  const last = keyRefreshed.get(jid) || 0;
  if (!force && Date.now() - last < KEY_REFRESH_MS) return 0;
  let removed = 0;
  try {
    removed = await deps.waAuth.clearKeysByPrefix('sender-key-memory', jid.split('@')[0]);
  } catch (e) {
    log('Could not refresh the group key memory:', e.message);
  }
  keyRefreshed.set(jid, Date.now());
  if (removed) log(`Group key memory cleared for ${jid} - every member will get the key again`);
  return removed;
}

const groupCache = new Map();
async function groupMeta(jid, fresh = false) {
  const hit = groupCache.get(jid);
  if (!fresh && hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.data;
  if (!activeSock) throw new Error('WhatsApp socket is not active');
  const data = await activeSock.groupMetadata(jid);
  groupCache.set(jid, { at: Date.now(), data });
  return data;
}

const logger = pino({ level: process.env.BAILEYS_LOG || 'silent' });
const QR_TIMEOUT_MS = 75000;

const deps = {
  makeSocket: makeWASocket,
  fetchVersion: fetchLatestBaileysVersion,
  waAuth: defaultWaAuth,
  startDelayMs: undefined,
  watchdogMs: undefined,
};

let activeSock = null;
let starting = false;
let shuttingDown = false;
let reconnectAttempts = 0;
let reconnectTimer = null;
let watchdogTimer = null;
let pairingTimer = null;
let wantPairingFor = null;

const status = {
  // linking | connected | reconnecting | replaced | logged_out | error
  state: 'linking',
  stage: 'starting',     // starting | handover | qr | refreshing | pairing | finishing | done
  qrDataUrl: null,
  qrExpiresAt: null,
  pairingCode: null,
  pairingNumber: null,
  me: null,
  lastError: null,
  connectedAt: null,
  attempts: 0,
};

const isConnected = () => status.state === 'connected';
const hasSession = () => deps.waAuth.hasSession();

function clearTimers() {
  clearTimeout(reconnectTimer);
  clearTimeout(watchdogTimer);
  clearTimeout(pairingTimer);
  reconnectTimer = null;
  watchdogTimer = null;
  pairingTimer = null;
}

function detachSocket(s) {
  if (!s) return;
  try { s.ev?.removeAllListeners?.('connection.update'); } catch {}
  try { s.ev?.removeAllListeners?.('creds.update'); } catch {}
  try { s.ev?.removeAllListeners?.(); } catch {}
  try { s.end?.(undefined); } catch {}
}

function scheduleRestart(ms) {
  if (shuttingDown) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    start().catch((e) => log('Reconnect error:', e.message));
  }, ms);
  reconnectTimer.unref?.();
}

function armWatchdog(s) {
  clearTimeout(watchdogTimer);
  const ms = deps.watchdogMs !== undefined
    ? Number(deps.watchdogMs)
    : Number(process.env.WA_CONNECT_WATCHDOG_MS || 60000);
  if (!ms || ms <= 0) return;

  watchdogTimer = setTimeout(() => {
    watchdogTimer = null;
    if (shuttingDown || activeSock !== s || isConnected()) return;
    if (status.qrDataUrl || status.pairingCode) return;
    log(`WhatsApp connection watchdog triggered after ${Math.round(ms / 1000)}s without open/QR - restarting`);
    detachSocket(s);
    activeSock = null;
    reconnectAttempts++;
    const delay = Math.min(60000, 2000 * reconnectAttempts);
    status.state = hasSession() ? 'reconnecting' : 'linking';
    status.lastError = 'Connection timed out while starting - retrying';
    scheduleRestart(delay);
  }, ms);
  watchdogTimer.unref?.();
}

function getStartupDelayMs() {
  if (deps.startDelayMs !== undefined && deps.startDelayMs !== null) {
    return Math.max(0, Number(deps.startDelayMs) || 0);
  }
  if (process.env.WHATSAPP_START_DELAY_MS !== undefined && process.env.WHATSAPP_START_DELAY_MS !== '') {
    return Math.max(0, Number(process.env.WHATSAPP_START_DELAY_MS) || 0);
  }
  if (process.env.RENDER || process.env.RENDER_EXTERNAL_URL) return 25000;
  return 0;
}

// Wait for deploy handover in cloud environments before connecting so the previous
// instance can finish flushing final Signal keys and cleanly disconnect.
async function boot() {
  shuttingDown = false;
  if (!deps.waAuth.info.loaded) {
    throw new Error('Cannot start WhatsApp before persistent session storage finishes loading');
  }
  const delayMs = getStartupDelayMs();
  if (delayMs > 0 && deps.waAuth.hasSession()) {
    status.state = 'reconnecting';
    status.stage = 'handover';
    status.lastError = null;
    log(`Waiting ${Math.round(delayMs / 1000)}s for previous instance handover before connecting WhatsApp...`);
    await sleep(delayMs);
    if (shuttingDown) return;
    try {
      await deps.waAuth.reload();
      log('Re-read remote session table after handover delay');
    } catch (e) {
      log('Could not reload session table after handover delay, using loaded copy:', e.message);
    }
  }
  if (shuttingDown) return;
  await start();
}

async function start() {
  if (starting || shuttingDown) return;
  if (!deps.waAuth.info.loaded) {
    throw new Error('Cannot start WhatsApp before persistent session storage finishes loading');
  }
  starting = true;
  if (!sentStore.size) loadSent();
  clearTimers();

  try {
    if (activeSock) {
      detachSocket(activeSock);
      activeSock = null;
    }

    if (deps.waAuth.hasUnfinishedPairing()) {
      log('Detected unfinished WhatsApp pairing attempt (me without account) - clearing session to avoid login loop');
      await deps.waAuth.clear({ archive: false });
    }

    const { state, saveCreds } = await deps.waAuth.getAuthState();
    let version;
    try { ({ version } = await deps.fetchVersion()); } catch {}

    if (!deps.waAuth.hasSession()) {
      status.state = 'linking';
      if (!status.qrDataUrl && !status.pairingCode) status.stage = 'starting';
    } else if (status.stage === 'finishing') {
      status.state = 'linking';
    } else if (status.state !== 'connected') {
      status.state = 'reconnecting';
    }
    status.attempts++;

    const s = deps.makeSocket({
      ...(version ? { version } : {}),
      auth: state,
      logger,
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      printQRInTerminal: false,
      qrTimeout: QR_TIMEOUT_MS,
      connectTimeoutMs: 60000,
      keepAliveIntervalMs: 25000,
      retryRequestDelayMs: 1000,
      maxMsgRetryCount: 5,
      defaultQueryTimeoutMs: 60000,
      getMessage: async (key) => sentStore.get(key?.id) || undefined,
      cachedGroupMetadata: async (jid) => groupCache.get(jid)?.data,
    });
    activeSock = s;
    armWatchdog(s);

    s.ev.on('creds.update', async () => {
      if (activeSock !== s || shuttingDown) return;
      await saveCreds();
    });

    if (wantPairingFor && !deps.waAuth.hasSession()) {
      const number = wantPairingFor;
      pairingTimer = setTimeout(async () => {
        pairingTimer = null;
        if (activeSock !== s || shuttingDown || deps.waAuth.hasSession()) return;
        try {
          const code = await s.requestPairingCode(number);
          if (activeSock !== s || shuttingDown) return;
          clearTimeout(watchdogTimer);
          watchdogTimer = null;
          status.pairingCode = code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
          status.pairingNumber = number;
          status.stage = 'pairing';
          status.qrDataUrl = null;
          log(`Pairing code for ${number}: ${status.pairingCode}`);
        } catch (e) {
          wantPairingFor = null;
          status.lastError = 'Could not get a pairing code: ' + e.message;
          status.stage = 'qr';
          log(status.lastError);
        }
      }, 1500);
      pairingTimer.unref?.();
    }

    s.ev.on('connection.update', async (u) => {
      if (activeSock !== s || shuttingDown) return;
      const { connection, lastDisconnect, qr } = u;

      if (qr && !wantPairingFor) {
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
        status.state = 'linking';
        status.stage = 'qr';
        status.qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
        status.qrExpiresAt = Date.now() + QR_TIMEOUT_MS;
        status.lastError = null;
        if (process.env.PRINT_QR !== 'false') {
          console.log(await QRCode.toString(qr, { type: 'terminal', small: true }));
          log('Scan the QR above, or open the dashboard.');
        }
      }

      if (connection === 'open') {
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
        reconnectAttempts = 0;
        wantPairingFor = null;
        Object.assign(status, {
          state: 'connected', stage: 'done', qrDataUrl: null, qrExpiresAt: null,
          pairingCode: null, pairingNumber: null, lastError: null,
          connectedAt: new Date().toISOString(),
          me: { id: jidNormalizedUser(s.user?.id || ''), name: s.user?.name || '' },
        });
        log(`WhatsApp connected as ${status.me.id}`);
        deps.waAuth.flush({ force: true }).catch((e) => log('Initial session flush failed:', e.message));
      }

      if (connection === 'close') {
        clearTimeout(watchdogTimer);
        clearTimeout(pairingTimer);
        watchdogTimer = null;
        pairingTimer = null;

        const code = lastDisconnect?.error?.output?.statusCode;
        const msg = lastDisconnect?.error?.message || '';

        // Always detach and remove listeners from the closed socket before handling close
        detachSocket(s);
        activeSock = null;

        if (code === DisconnectReason.connectionReplaced) {
          Object.assign(status, {
            state: 'replaced',
            qrDataUrl: null,
            lastError: 'Another copy of this bot took over the WhatsApp session. Run only one copy (PC or server, not both), then press Reconnect.',
          });
          return log(status.lastError);
        }

        if (code === DisconnectReason.loggedOut) {
          log('WhatsApp was logged out / unlinked. Clearing stored session and starting fresh for a new QR.');
          reconnectAttempts = 0;
          wantPairingFor = null;
          Object.assign(status, {
            state: 'logged_out',
            stage: 'starting',
            me: null,
            qrDataUrl: null,
            pairingCode: null,
            lastError: 'WhatsApp unlinked or expired this session. Scan the new QR code or try Restore saved session.',
          });
          await deps.waAuth.clear({ archive: true });
          return scheduleRestart(1000);
        }

        if (code === DisconnectReason.restartRequired) {
          status.stage = 'finishing';
          status.qrDataUrl = null;
          log('Link accepted - finishing connection…');
          return scheduleRestart(500);
        }

        if (!deps.waAuth.hasSession()) {
          status.state = 'linking';
          status.stage = status.pairingCode ? 'pairing' : 'refreshing';
          status.lastError = null;
          return scheduleRestart(1200);
        }

        reconnectAttempts++;
        const delay = Math.min(60000, 2000 * reconnectAttempts);
        status.state = 'reconnecting';
        status.lastError = msg || `connection closed (${code})`;
        log(`WhatsApp disconnected (${code}). Reconnecting in ${Math.round(delay / 1000)}s`);
        scheduleRestart(delay);
      }
    });
  } finally {
    starting = false;
  }
}

async function stop() {
  shuttingDown = true;
  clearTimers();
  const s = activeSock;
  activeSock = null;
  detachSocket(s);
  await deps.waAuth.flush().catch((e) => log('Session flush on stop failed:', e.message));
}

async function requestPairingCode(phone) {
  const number = digits(phone);
  if (number.length < 8) throw new Error('Enter the full number with country code, digits only (example: 923001234567)');
  if (isConnected()) throw new Error('Already connected. Log out first to link another number.');
  wantPairingFor = number;
  status.pairingCode = null;
  status.qrDataUrl = null;
  status.stage = 'pairing';
  await start();
  for (let i = 0; i < 40; i++) {
    if (status.pairingCode) return status.pairingCode;
    if (status.lastError) throw new Error(status.lastError);
    await sleep(500);
  }
  throw new Error('WhatsApp did not send a pairing code. Check your internet and try again.');
}

async function newQr() {
  wantPairingFor = null;
  status.pairingCode = null;
  status.qrDataUrl = null;
  status.stage = 'starting';
  await start();
}

async function logout() {
  clearTimers();
  wantPairingFor = null;
  reconnectAttempts = 0;
  const s = activeSock;
  activeSock = null;
  if (s) {
    try { s.ev?.removeAllListeners?.(); } catch {}
    try { await s.logout?.(); } catch {}
    try { s.end?.(undefined); } catch {}
  }
  Object.assign(status, { state: 'linking', stage: 'starting', me: null, qrDataUrl: null, pairingCode: null, connectedAt: null, lastError: null });
  await deps.waAuth.clear({ archive: false });
  if (!shuttingDown) await start();
}

async function reconnect() {
  shuttingDown = false;
  reconnectAttempts = 0;
  status.lastError = null;
  if (!deps.waAuth.hasSession()) {
    await deps.waAuth.reload().catch(() => {});
  }
  await start();
}

async function restoreSession() {
  if (isConnected()) return { restored: 'already_connected' };
  shuttingDown = false;
  reconnectAttempts = 0;
  wantPairingFor = null;
  status.pairingCode = null;
  status.lastError = null;
  const src = await deps.waAuth.reload({ includePrev: true });
  if (!deps.waAuth.hasSession()) {
    throw new Error('No saved WhatsApp session was found in remote storage. Please scan the QR code or use a pairing code.');
  }
  status.qrDataUrl = null;
  status.stage = 'starting';
  await start();
  return { restored: src };
}

async function listGroups() {
  if (!isConnected() || !activeSock) throw new Error('WhatsApp is not connected');
  const groups = await activeSock.groupFetchAllParticipating();
  const meIds = new Set([activeSock.user?.id, activeSock.user?.lid].filter(Boolean).map((j) => jidNormalizedUser(j)));
  return Object.values(groups)
    .map((g) => {
      const parts = g.participants || [];
      const me = parts.find((p) => meIds.has(jidNormalizedUser(p.id || '')) || meIds.has(jidNormalizedUser(p.jid || '')));
      const admin = me ? !!me.admin : false;
      let kind = 'group';
      if (g.isCommunity) kind = 'community';
      else if (g.isCommunityAnnounce || (g.linkedParent && g.announce)) kind = 'announce';
      else if (g.linkedParent) kind = 'sub';
      return {
        id: g.id,
        name: g.subject || '(no name)',
        kind,
        type: { community: 'Community (cannot post here)', announce: 'Community Announcements', sub: 'Group inside a community', group: 'Group' }[kind],
        members: parts.length,
        admin,
        adminOnly: !!g.announce,
        canPost: kind !== 'community' && (!g.announce || admin),
      };
    })
    .sort((a, b) => (b.canPost - a.canPost) || (b.admin - a.admin) || a.name.localeCompare(b.name));
}

async function sendImage(jid, buffer, mimetype, caption) {
  if (!isConnected() || !activeSock) throw new Error('WhatsApp is not connected');
  let members = null;
  if (jid.endsWith('@g.us')) {
    try {
      const meta = await groupMeta(jid, true);
      members = (meta.participants || []).length;
    } catch (e) {
      log('Could not refresh the group member list:', e.message);
    }
    await refreshSenderKey(jid);
  }
  const msg = await activeSock.sendMessage(jid, { image: buffer, mimetype, ...(caption ? { caption } : {}) });
  rememberSent(msg);
  return { id: msg?.key?.id || null, members };
}

async function sendText(jid, text) {
  if (!isConnected() || !activeSock) throw new Error('WhatsApp is not connected');
  rememberSent(await activeSock.sendMessage(jid, { text }));
}

function _configureForTest(overrides = {}) {
  clearTimers();
  detachSocket(activeSock);
  activeSock = null;
  starting = false;
  shuttingDown = false;
  reconnectAttempts = 0;
  wantPairingFor = null;
  Object.assign(status, {
    state: 'linking',
    stage: 'starting',
    qrDataUrl: null,
    qrExpiresAt: null,
    pairingCode: null,
    pairingNumber: null,
    me: null,
    lastError: null,
    connectedAt: null,
    attempts: 0,
  });
  Object.assign(deps, {
    makeSocket: overrides.makeSocket ?? makeWASocket,
    fetchVersion: overrides.fetchVersion ?? fetchLatestBaileysVersion,
    waAuth: overrides.waAuth ?? defaultWaAuth,
    startDelayMs: overrides.startDelayMs,
    watchdogMs: overrides.watchdogMs,
  });
}

module.exports = {
  boot,
  start,
  stop,
  status,
  isConnected,
  hasSession,
  groupMeta,
  refreshSenderKey,
  requestPairingCode,
  newQr,
  logout,
  reconnect,
  restoreSession,
  listGroups,
  sendImage,
  sendText,
  _configureForTest,
  _getActiveSock: () => activeSock,
  _getReconnectAttempts: () => reconnectAttempts,
};
