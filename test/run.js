const assert = require('assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { proto, DisconnectReason } = require('@whiskeysockets/baileys');

const { createAuthManager } = require('../src/waAuth');
const wa = require('../src/whatsapp');
const { sleep } = require('../src/util');

function makeMemoryRemote() {
  let storedTable = null;
  let prevTable = null;
  let saveCalls = 0;
  let clearCalls = 0;
  let loadCalls = 0;
  let failLoads = 0;

  return {
    get saveCalls() { return saveCalls; },
    get clearCalls() { return clearCalls; },
    get loadCalls() { return loadCalls; },
    setFailLoads(n) { failLoads = n; },
    getRawTable() { return storedTable ? { ...storedTable } : null; },
    setRawTable(obj) { storedTable = obj ? { ...obj } : null; },
    adapter: {
      isRemote: () => true,
      async load({ includePrev = false } = {}) {
        loadCalls++;
        if (failLoads > 0) {
          failLoads--;
          throw new Error('Transient remote DB failure');
        }
        if (storedTable) return { source: 'remote', entries: { ...storedTable } };
        if (includePrev && prevTable) return { source: 'sheet-prev', entries: { ...prevTable } };
        return { source: 'none', entries: {} };
      },
      async save(table) {
        saveCalls++;
        storedTable = Object.fromEntries(table.entries());
      },
      async clear({ archive = false } = {}) {
        clearCalls++;
        if (archive && storedTable) prevTable = { ...storedTable };
        storedTable = null;
      },
    },
  };
}

function makeFakeSocket() {
  const ev = new EventEmitter();
  let ended = false;
  let loggedOut = false;
  const sock = {
    ev,
    user: { id: '923001234567:1@s.whatsapp.net', name: 'Test Bot' },
    end() { ended = true; },
    async logout() { loggedOut = true; },
    get _ended() { return ended; },
    get _loggedOut() { return loggedOut; },
  };
  return sock;
}

async function testBufferJsonRoundTripAndSyncKey() {
  const remote = makeMemoryRemote();
  const mgr1 = createAuthManager({ adapter: remote.adapter, flushDebounceMs: 20 });
  await mgr1.init();

  const auth1 = await mgr1.getAuthState();
  const noisePriv = Buffer.from([1, 2, 3, 4, 250, 255]);
  const signedPub = Buffer.from([9, 8, 7, 6]);
  auth1.state.creds.noiseKey = { private: noisePriv, public: signedPub };
  auth1.state.creds.me = { id: '923001234567@s.whatsapp.net', name: 'Bot' };
  auth1.state.creds.account = {
    details: Buffer.from('account-details'),
    accountSignatureKey: Buffer.from('sig-key'),
    accountSignature: Buffer.from('sig'),
    deviceSignature: Buffer.from('dev-sig'),
  };
  await auth1.saveCreds();

  const rawAppStateKey = {
    keyData: Buffer.from([10, 20, 30, 40]),
    fingerprint: { rawId: 42, currentIndex: 1, deviceIndexes: [0, 1] },
    timestamp: 1700000000,
  };
  const signalSessionBuf = Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]);
  await auth1.state.keys.set({
    'app-state-sync-key': { 'key/1': rawAppStateKey },
    session: { '923009998887.0': { record: signalSessionBuf } },
    'sender-key': { '120363001@g.us::923009998887.0': { chainKey: Buffer.from([5, 6]) } },
    'sender-key-memory': { '120363001@g.us': { '923009998887.0': true } },
  });
  await mgr1.flush();

  assert.strictEqual(mgr1.hasSession(), true);
  assert.strictEqual(mgr1.hasUnfinishedPairing(), false);

  // Reload in a brand-new manager from persistent storage only (zero local files)
  const mgr2 = createAuthManager({ adapter: remote.adapter, flushDebounceMs: 20 });
  await mgr2.init();
  assert.strictEqual(mgr2.hasSession(), true);

  const auth2 = await mgr2.getAuthState();
  assert.ok(Buffer.isBuffer(auth2.state.creds.noiseKey.private), 'noiseKey.private must revive as Buffer');
  assert.deepStrictEqual(auth2.state.creds.noiseKey.private, noisePriv);
  assert.deepStrictEqual(auth2.state.creds.account.details, Buffer.from('account-details'));

  const gotSync = await auth2.state.keys.get('app-state-sync-key', ['key/1']);
  assert.ok(gotSync['key/1'] instanceof proto.Message.AppStateSyncKeyData, 'app-state-sync-key must be wrapped with AppStateSyncKeyData.fromObject');
  assert.deepStrictEqual(Buffer.from(gotSync['key/1'].keyData), Buffer.from([10, 20, 30, 40]));

  const gotSession = await auth2.state.keys.get('session', ['923009998887.0']);
  assert.ok(Buffer.isBuffer(gotSession['923009998887.0'].record));
  assert.deepStrictEqual(gotSession['923009998887.0'].record, signalSessionBuf);

  // Prefix collision test: listIds('sender-key') must NOT include 'sender-key-memory'
  const senderKeyIds = [];
  for await (const id of auth2.state.keys.listIds('sender-key')) senderKeyIds.push(id);
  assert.deepStrictEqual(senderKeyIds, ['120363001@g.us::923009998887.0']);

  console.log('1. BufferJSON & AppStateSyncKeyData round-trip: PASSED');
}

async function testStorageRetryAndUnfinishedPairing() {
  const remote = makeMemoryRemote();
  remote.setFailLoads(2); // fail first 2 attempts, succeed on 3rd
  remote.setRawTable({
    creds: JSON.stringify({ me: { id: '123@s.whatsapp.net' } }), // me without account => unfinished pairing
    'pre-key-1': JSON.stringify({ key: 'stale' }),
  });

  const mgr = createAuthManager({ adapter: remote.adapter });
  // Before init(), getAuthState must refuse
  await assert.rejects(() => mgr.getAuthState(), /not finished loading/i);

  await mgr.init({ retryDelayMs: 5 });
  assert.strictEqual(remote.loadCalls, 3, 'init() must retry loading persistent storage until it succeeds');
  assert.strictEqual(mgr.hasSession(), false);
  assert.strictEqual(mgr.hasUnfinishedPairing(), true);

  const sockets = [];
  wa._configureForTest({
    waAuth: mgr,
    startDelayMs: 0,
    watchdogMs: 0,
    fetchVersion: async () => ({ version: [2, 3000, 1] }),
    makeSocket: (cfg) => {
      assert.strictEqual(cfg.markOnlineOnConnect, false);
      assert.strictEqual(cfg.syncFullHistory, false);
      assert.strictEqual(cfg.shouldSyncHistoryMessage(), false);
      assert.strictEqual(cfg.auth.creds.me, undefined, 'unfinished pairing must be cleared before makeWASocket');
      const s = makeFakeSocket();
      sockets.push(s);
      return s;
    },
  });

  await wa.boot();
  assert.strictEqual(sockets.length, 1);
  assert.strictEqual(remote.clearCalls, 1, 'unfinished pairing must clear remote storage before start');
  await wa.stop();

  console.log('2. Storage retry gate & unfinished pairing cleanup: PASSED');
}

async function testDisconnectReasonsAndStaleSockets() {
  const remote = makeMemoryRemote();
  const mgr = createAuthManager({ adapter: remote.adapter, flushDebounceMs: 10 });
  await mgr.init();
  const auth = await mgr.getAuthState();
  auth.state.creds.me = { id: '923001234567@s.whatsapp.net' };
  auth.state.creds.account = { details: Buffer.from('ok') };
  await auth.saveCreds();

  const sockets = [];
  wa._configureForTest({
    waAuth: mgr,
    startDelayMs: 0,
    watchdogMs: 0,
    fetchVersion: async () => ({ version: [2, 3000, 1] }),
    makeSocket: () => {
      const s = makeFakeSocket();
      sockets.push(s);
      return s;
    },
  });

  await wa.start();
  const s1 = sockets[0];
  s1.ev.emit('connection.update', { connection: 'open' });
  assert.strictEqual(wa.isConnected(), true);

  // creds.update must flush immediately
  auth.state.creds.platform = 'smba';
  const beforeSaves = remote.saveCalls;
  s1.ev.emit('creds.update');
  await sleep(20);
  assert.ok(remote.saveCalls > beforeSaves, 'creds.update must flush to persistent storage');

  // Network disconnect should schedule reconnect with backoff min(60000, 2000 * attempts)
  s1.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: DisconnectReason.connectionLost }, message: 'lost' } },
  });
  await sleep(10);
  assert.strictEqual(wa.status.state, 'reconnecting');
  assert.strictEqual(wa._getReconnectAttempts(), 1);
  assert.strictEqual(s1._ended, true);
  assert.strictEqual(s1.ev.listenerCount('connection.update'), 0, 'old socket listeners must be removed on close');

  // Emitting another event on stale socket s1 must be ignored
  s1.ev.emit('connection.update', { connection: 'open' });
  assert.strictEqual(wa.status.state, 'reconnecting');

  // Start s2 and verify connectionReplaced does NOT reconnect
  await wa.start();
  const s2 = sockets[1];
  s2.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: DisconnectReason.connectionReplaced } } },
  });
  await sleep(10);
  assert.strictEqual(wa.status.state, 'replaced');
  assert.strictEqual(wa._getActiveSock(), null);

  // Start s3 and verify loggedOut clears session, resets backoff, and archives previous
  await wa.start();
  const s3 = sockets[2];
  s3.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } },
  });
  await sleep(20);
  assert.strictEqual(wa.status.state, 'logged_out');
  assert.strictEqual(wa._getReconnectAttempts(), 0);
  assert.strictEqual(mgr.hasSession(), false);
  assert.ok(remote.clearCalls >= 1);

  await wa.stop();
  console.log('3. Disconnect reasons, stale socket guard & creds flush: PASSED');
}

async function testHandoverWatchdogAndGracefulStop() {
  const remote = makeMemoryRemote();
  const mgr = createAuthManager({ adapter: remote.adapter, flushDebounceMs: 200 });
  await mgr.init();
  const auth = await mgr.getAuthState();
  auth.state.creds.me = { id: '923001234567@s.whatsapp.net' };
  auth.state.creds.account = { details: Buffer.from('handover') };
  await auth.saveCreds();

  // Simulate previous instance writing a final Signal key during the handover delay
  setTimeout(() => {
    const t = remote.getRawTable();
    remote.setRawTable({
      ...t,
      'pre-key-99': require('../src/waAuth').serializeValue({ id: 99, pub: Buffer.from([7, 7]) }),
    });
  }, 20);

  const sockets = [];
  wa._configureForTest({
    waAuth: mgr,
    startDelayMs: 60,
    watchdogMs: 50,
    fetchVersion: async () => ({ version: [2, 3000, 1] }),
    makeSocket: () => {
      const s = makeFakeSocket();
      sockets.push(s);
      return s;
    },
  });

  await wa.boot();
  assert.strictEqual(sockets.length, 1);
  const reloadedAuth = await mgr.getAuthState();
  const pk99 = await reloadedAuth.state.keys.get('pre-key', ['99']);
  assert.deepStrictEqual(pk99['99'].pub, Buffer.from([7, 7]), 'boot() must re-read session table after handover delay');

  // Watchdog should detach hung socket after 50ms without open or QR
  const hungSock = sockets[0];
  await sleep(80);
  assert.strictEqual(hungSock._ended, true, '60s watchdog must detach hung socket');
  assert.ok(wa._getReconnectAttempts() >= 1);

  // Queue a pending Signal key write and call wa.stop() -> must flush without logout()
  await wa.start();
  const sActive = sockets[sockets.length - 1];
  await reloadedAuth.state.keys.set({ session: { '111.0': { key: Buffer.from([42]) } } });
  const savesBeforeStop = remote.saveCalls;
  await wa.stop();
  assert.strictEqual(sActive._ended, true);
  assert.strictEqual(sActive._loggedOut, false, 'graceful stop() must NOT call logout()');
  assert.ok(remote.saveCalls > savesBeforeStop, 'graceful stop() must flush pending Signal key writes');

  console.log('4. Deploy handover reload, watchdog & graceful stop: PASSED');
}

async function testLiveServerEndpointsAndShutdown() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qh-live-'));
  const port = 3467;
  const child = spawn(process.execPath, ['index.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: tmpDir,
      AUTO_TUNNEL: 'false',
      PRINT_QR: 'false',
      KEEP_ALIVE_INTERVAL_MIN: '4',
      KEEP_ALIVE_LOCAL: 'true',
      SHEETS_WEBAPP_URL: '',
      DASHBOARD_PASSWORD: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let logs = '';
  child.stdout.on('data', (d) => { logs += d.toString(); });
  child.stderr.on('data', (d) => { logs += d.toString(); });

  try {
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 30; i++) {
      try {
        const r = await fetch(`${base}/health`);
        if (r.ok && (await r.text()) === 'ok') { ready = true; break; }
      } catch {}
      await sleep(250);
    }
    assert.strictEqual(ready, true, 'Server must respond on /health. Logs:\n' + logs);

    const pingRes = await fetch(`${base}/ping`);
    assert.strictEqual(pingRes.status, 200);
    const pingJson = await pingRes.json();
    assert.strictEqual(pingJson.ok, true);
    assert.strictEqual(pingJson.keepAlive.intervalMin, 4);

    const pingNow = await fetch(`${base}/api/ping-now`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.strictEqual(pingNow.status, 200);
    const pingNowJson = await pingNow.json();
    assert.strictEqual(pingNowJson.keepAlive.lastStatus, 200);

    const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    child.kill('SIGTERM');
    const exited = await Promise.race([
      exitPromise,
      sleep(5000).then(() => ({ code: 'timeout', signal: null })),
    ]);
    if (process.platform === 'win32') {
      assert.ok(exited.code === 0 || exited.code === null, `Unexpected exit on Windows: ${JSON.stringify(exited)}`);
    } else {
      assert.strictEqual(exited.code, 0, 'Graceful SIGTERM shutdown must exit cleanly with code 0');
    }

    console.log('5. Live server /health, /ping & shutdown: PASSED');
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
    await sleep(100);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

(async () => {
  await testBufferJsonRoundTripAndSyncKey();
  await testStorageRetryAndUnfinishedPairing();
  await testDisconnectReasonsAndStaleSockets();
  await testHandoverWatchdogAndGracefulStop();
  await testLiveServerEndpointsAndShutdown();
  console.log('\nALL TESTS PASSED');
})().catch((e) => {
  console.error('\nTEST FAILED:', e);
  process.exit(1);
});
