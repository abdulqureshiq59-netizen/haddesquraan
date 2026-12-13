// Built-in keep-alive service that pings /health every 4 minutes when a public URL is configured,
// keeping the instance awake on PaaS hosts without needing an external monitor.
const { log } = require('./util');

const PING_TIMEOUT_MS = 15000;

let timer = null;
let initialTimer = null;
let serverPort = 3000;

const state = {
  enabled: String(process.env.KEEP_ALIVE || 'true').toLowerCase() !== 'false',
  running: false,
  intervalMin: Math.min(60, Math.max(1, Number(process.env.KEEP_ALIVE_INTERVAL_MIN || 4) || 4)),
  targetUrl: null,
  isExternal: false,
  pingCount: 0,
  lastPingAt: null,
  lastOkAt: null,
  lastStatus: null,
  lastLatencyMs: null,
  lastError: null,
};

function normalizePingUrl(raw) {
  const u = new URL(String(raw).trim());
  if (!u.pathname || u.pathname === '/') u.pathname = '/health';
  return u.toString();
}

function resolveTarget(port = serverPort) {
  let raw = (process.env.KEEP_ALIVE_URL || process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').trim();
  let isExternal = Boolean(raw);
  if (!raw) {
    try {
      const t = require('./tunnel').current();
      if (t) { raw = t; isExternal = true; }
    } catch {}
  }
  if (!raw) raw = `http://127.0.0.1:${port}`;
  try {
    return { url: normalizePingUrl(raw), isExternal };
  } catch {
    return { url: `http://127.0.0.1:${port}/health`, isExternal: false };
  }
}

async function pingNow() {
  const { url, isExternal } = resolveTarget(serverPort);
  state.targetUrl = url;
  state.isExternal = isExternal;

  const started = Date.now();
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), PING_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': 'qh-bot-keepalive/1.0', Accept: 'application/json,text/plain' },
      signal: ctrl.signal,
    });
    state.pingCount++;
    state.lastPingAt = new Date().toISOString();
    state.lastStatus = res.status;
    state.lastLatencyMs = Date.now() - started;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (state.pingCount === 1 || state.lastError) {
      log(`Keep-alive ping OK -> ${url} (${res.status}, ${state.lastLatencyMs}ms)`);
    }
    state.lastOkAt = state.lastPingAt;
    state.lastError = null;
  } catch (e) {
    state.pingCount++;
    state.lastPingAt = new Date().toISOString();
    state.lastLatencyMs = Date.now() - started;
    state.lastError = e.name === 'AbortError' ? 'Ping timed out' : e.message;
    log(`Keep-alive ping failed (${url}): ${state.lastError}`);
  } finally {
    clearTimeout(timeout);
  }
  return status();
}

function start(port = 3000) {
  serverPort = port;
  stop();
  if (!state.enabled) {
    log('Keep-alive self-ping is disabled (KEEP_ALIVE=false)');
    return;
  }
  const { url, isExternal } = resolveTarget(serverPort);
  state.targetUrl = url;
  state.isExternal = isExternal;
  if (!isExternal && String(process.env.KEEP_ALIVE_LOCAL || '') !== 'true') {
    state.running = false;
    log('Keep-alive self-ping idle (no PUBLIC_URL / RENDER_EXTERNAL_URL configured)');
    return;
  }
  state.running = true;

  const ms = state.intervalMin * 60 * 1000;
  initialTimer = setTimeout(() => { pingNow().catch(() => {}); }, 30000);
  initialTimer.unref?.();
  timer = setInterval(() => { pingNow().catch(() => {}); }, ms);
  timer.unref?.();
  log(`Keep-alive self-ping active every ${state.intervalMin} min -> ${url}`);
}

function stop() {
  if (initialTimer) clearTimeout(initialTimer);
  if (timer) clearInterval(timer);
  initialTimer = null;
  timer = null;
  state.running = false;
}

function status() {
  const { url, isExternal } = resolveTarget(serverPort);
  return { ...state, targetUrl: state.targetUrl || url, isExternal };
}

module.exports = { start, stop, pingNow, status };
