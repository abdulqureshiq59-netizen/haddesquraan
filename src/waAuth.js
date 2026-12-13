// Persistent remote auth state adapter for Baileys (zero local auth files).
// Stores "creds" and Signal keys ("${type}-${id}") as JSON serialized with BufferJSON
// in persistent external storage (Google Sheets by default, or an injected adapter).
const {
  BufferJSON,
  proto,
  initAuthCreds,
  makeCacheableSignalKeyStore,
} = require('@whiskeysockets/baileys');
const sheets = require('./sheets');
const { log, sleep, encode, decode } = require('./util');

const BLOB_KEY = 'wa-session';
const PREV_BLOB_KEY = 'wa-session-prev';
const LEGACY_BLOB_KEY = 'wa-auth';
const LEGACY_PREV_BLOB_KEY = 'wa-auth-prev';
const MAX_REMOTE_CHARS = Number(process.env.WA_SESSION_MAX_CHARS || 48000);
const TYPES_WITH_PREFIX_COLLISIONS = ['sender-key', 'sender-key-memory'];

function serializeValue(value) {
  return JSON.stringify(value, BufferJSON.replacer);
}

function deserializeValue(raw, type) {
  if (typeof raw !== 'string' || !raw.length) return null;
  let value = JSON.parse(raw, BufferJSON.reviver);
  if (type === 'app-state-sync-key' && value) {
    value = proto.Message.AppStateSyncKeyData.fromObject(value);
  }
  return value;
}

function encodeBoundedTable(table) {
  const entries = Object.fromEntries(table.entries());
  let encoded = encode(entries);
  if (encoded.length <= MAX_REMOTE_CHARS) return encoded;

  // Google Sheets cells reject payloads above 50,000 characters. Preserve login
  // credentials and essential sync/sender keys first, dropping oldest per-chat
  // session entries only if needed so remote persistence never fails silently.
  const essential = {};
  const sessionEntries = [];
  for (const [k, v] of table.entries()) {
    if (k.startsWith('session-')) sessionEntries.push([k, v]);
    else essential[k] = v;
  }
  const trimmed = { ...essential };
  let kept = 0;
  for (let i = sessionEntries.length - 1; i >= 0; i--) {
    const [k, v] = sessionEntries[i];
    trimmed[k] = v;
    const candidate = encode(trimmed);
    if (candidate.length > MAX_REMOTE_CHARS) {
      delete trimmed[k];
      break;
    }
    encoded = candidate;
    kept++;
  }
  if (kept === 0) encoded = encode(essential);
  log(`Session table trimmed to fit remote cell limit (kept ${kept}/${sessionEntries.length} chat sessions)`);
  return encoded;
}

function convertLegacyBlob(rawBlob) {
  const files = decode(rawBlob);
  const out = {};
  for (const [name, content] of Object.entries(files || {})) {
    const base = String(name).split(/[\\/]/).pop() || '';
    if (!base.endsWith('.json')) continue;
    const key = base === 'creds.json' ? 'creds' : base.slice(0, -'.json'.length);
    if (typeof content === 'string' && content.length) out[key] = content;
  }
  return out;
}

function createSheetsAdapter() {
  return {
    isRemote: () => sheets.enabled(),
    async load({ includePrev = false } = {}) {
      if (!sheets.enabled()) return { source: 'memory', entries: null };
      const raw = await sheets.getBlob(BLOB_KEY);
      if (raw) return { source: 'sheet', entries: decode(raw) };

      const legacy = await sheets.getBlob(LEGACY_BLOB_KEY);
      if (legacy) {
        log('Migrating legacy wa-auth backup to persistent wa-session store');
        return { source: 'sheet-legacy', entries: convertLegacyBlob(legacy) };
      }

      if (includePrev) {
        const prev = await sheets.getBlob(PREV_BLOB_KEY);
        if (prev) return { source: 'sheet-prev', entries: decode(prev) };
        const legacyPrev = await sheets.getBlob(LEGACY_PREV_BLOB_KEY);
        if (legacyPrev) return { source: 'sheet-legacy-prev', entries: convertLegacyBlob(legacyPrev) };
      }
      return { source: 'none', entries: {} };
    },
    async save(table) {
      if (!sheets.enabled()) return;
      await sheets.saveBlob(BLOB_KEY, encodeBoundedTable(table));
    },
    async clear({ archive = false } = {}) {
      if (!sheets.enabled()) return;
      if (archive) {
        const existing = await sheets.getBlob(BLOB_KEY).catch(() => null);
        if (existing) await sheets.saveBlob(PREV_BLOB_KEY, existing).catch(() => {});
      }
      await sheets.saveBlob(BLOB_KEY, '');
    },
  };
}

function createAuthManager({ adapter = createSheetsAdapter(), logger = null, flushDebounceMs = 300 } = {}) {
  const table = new Map();
  const info = {
    loaded: false,
    restored: null,
    lastBackupAt: null,
    lastError: null,
  };

  let creds = initAuthCreds();
  let dirty = false;
  let flushTimer = null;
  let writeChain = Promise.resolve();
  let currentAuth = null;

  function enqueueWrite(fn) {
    const run = writeChain.then(fn, fn);
    writeChain = run.then(() => {}, () => {});
    return run;
  }

  function applyLoadedEntries(entries) {
    table.clear();
    if (entries && typeof entries === 'object') {
      for (const [k, v] of Object.entries(entries)) {
        if (typeof v === 'string' && v.length) table.set(k, v);
      }
    }
    const rawCreds = table.get('creds');
    if (rawCreds) {
      try {
        creds = deserializeValue(rawCreds, 'creds') || initAuthCreds();
      } catch (e) {
        log('Stored WhatsApp creds could not be parsed, starting fresh:', e.message);
        creds = initAuthCreds();
        table.delete('creds');
      }
    } else {
      creds = initAuthCreds();
    }
    dirty = false;
  }

  async function persistNow() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    return enqueueWrite(async () => {
      if (!dirty) return;
      // Clear dirty before the async save so writes arriving mid-save re-mark dirty
      dirty = false;
      try {
        await adapter.save(table);
        info.lastBackupAt = new Date().toISOString();
        info.lastError = null;
      } catch (e) {
        dirty = true;
        info.lastError = e.message;
        throw e;
      }
    });
  }

  function schedulePersist() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      persistNow().catch((e) => log('WhatsApp session flush failed:', e.message));
    }, flushDebounceMs);
    flushTimer.unref?.();
  }

  function iterateKeys(type) {
    const prefix = `${type}-`;
    const longerPrefixes = TYPES_WITH_PREFIX_COLLISIONS
      .filter((other) => other !== type && other.startsWith(`${type}-`))
      .map((other) => `${other}-`);
    const out = [];
    for (const key of table.keys()) {
      if (!key.startsWith(prefix)) continue;
      if (longerPrefixes.some((p) => key.startsWith(p))) continue;
      out.push({ key, id: key.slice(prefix.length) });
    }
    return out;
  }

  function buildAuthState() {
    const rawKeys = {
      async get(type, ids) {
        const data = {};
        for (const id of ids) {
          const raw = table.get(`${type}-${id}`);
          if (!raw) continue;
          try {
            const value = deserializeValue(raw, type);
            if (value !== null && value !== undefined) data[id] = value;
          } catch (e) {
            log(`Failed to parse stored key ${type}-${id}:`, e.message);
          }
        }
        return data;
      },
      async set(data) {
        let changed = false;
        for (const type of Object.keys(data || {})) {
          const entries = data[type] || {};
          for (const id of Object.keys(entries)) {
            const key = `${type}-${id}`;
            const value = entries[id];
            if (value === null || value === undefined) {
              if (table.delete(key)) changed = true;
            } else {
              table.set(key, serializeValue(value));
              changed = true;
            }
          }
        }
        if (changed) {
          dirty = true;
          schedulePersist();
        }
      },
      async clear() {
        for (const key of Array.from(table.keys())) {
          if (key !== 'creds') table.delete(key);
        }
        dirty = true;
        await persistNow();
      },
      async *list(type) {
        for (const { key, id } of iterateKeys(type)) {
          const raw = table.get(key);
          if (!raw) continue;
          try {
            const value = deserializeValue(raw, type);
            if (value !== null && value !== undefined) yield [id, value];
          } catch {}
        }
      },
      async *listIds(type) {
        for (const { id } of iterateKeys(type)) {
          yield id;
        }
      },
    };

    const cachedKeys = makeCacheableSignalKeyStore(rawKeys, logger || undefined);
    const saveCreds = async () => {
      table.set('creds', serializeValue(creds));
      dirty = true;
      await persistNow();
    };

    currentAuth = {
      state: { creds, keys: cachedKeys },
      saveCreds,
    };
    return currentAuth;
  }

  async function loadOnce({ includePrev = false } = {}) {
    const res = await adapter.load({ includePrev });
    applyLoadedEntries(res.entries);
    info.loaded = true;
    info.lastError = null;
    info.restored = res.source;
    if (['sheet-legacy', 'sheet-prev', 'sheet-legacy-prev'].includes(res.source) && hasSession()) {
      dirty = true;
      await persistNow().catch((e) => log('Session migration save failed:', e.message));
    }
    return res.source;
  }

  // Retry loading remote storage until it succeeds so makeWASocket is never
  // started with empty auth when a stored session might exist.
  async function init({ shouldAbort = () => false, retryDelayMs = null } = {}) {
    if (!adapter.isRemote()) {
      log('WARNING: SHEETS_WEBAPP_URL not set - WhatsApp session is in-memory only and will not persist across restarts.');
      await loadOnce();
      return info.restored;
    }

    let attempt = 0;
    while (!shouldAbort()) {
      attempt++;
      try {
        const src = await loadOnce();
        log(`WhatsApp remote session loaded (${src}, ${table.size} keys)`);
        return src;
      } catch (e) {
        info.lastError = e.message;
        const delayMs = retryDelayMs !== null ? retryDelayMs : Math.min(30000, 3000 * attempt);
        log(`Could not load WhatsApp session from remote storage (attempt ${attempt}): ${e.message} - retrying in ${Math.round(delayMs / 1000)}s`);
        await sleep(delayMs);
      }
    }
    return 'aborted';
  }

  async function reload({ includePrev = false } = {}) {
    // Flush any local dirty changes before re-reading, or overwrite cleanly from remote
    const src = await loadOnce({ includePrev });
    currentAuth = null;
    return src;
  }

  async function getAuthState() {
    if (!info.loaded) {
      throw new Error('WhatsApp session store has not finished loading yet');
    }
    if (!currentAuth || currentAuth.state.creds !== creds) {
      return buildAuthState();
    }
    return currentAuth;
  }

  // Completed QR / pairing login has both creds.me and creds.account
  const hasSession = () => Boolean(creds?.me && creds?.account);

  // Aborted pairing attempt has creds.me without creds.account
  const hasUnfinishedPairing = () => Boolean(creds?.me && !creds?.account);

  async function clear({ archive = false } = {}) {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    table.clear();
    creds = initAuthCreds();
    dirty = false;
    currentAuth = null;
    await enqueueWrite(async () => {
      await adapter.clear({ archive });
    });
  }

  async function flush({ force = false } = {}) {
    if (force && hasSession()) {
      table.set('creds', serializeValue(creds));
      dirty = true;
    }
    await persistNow();
  }

  async function clearKeysByPrefix(type, substring) {
    const matches = iterateKeys(type).filter(({ id }) => !substring || id.includes(substring));
    if (!matches.length) return 0;
    const patch = { [type]: {} };
    for (const { id } of matches) patch[type][id] = null;
    if (currentAuth?.state?.keys) {
      await currentAuth.state.keys.set(patch);
    } else {
      for (const { key } of matches) table.delete(key);
      dirty = true;
      schedulePersist();
    }
    return matches.length;
  }

  return {
    info,
    init,
    reload,
    getAuthState,
    hasSession,
    hasUnfinishedPairing,
    clear,
    flush,
    clearKeysByPrefix,
    _table: table,
  };
}

const defaultManager = createAuthManager();

module.exports = {
  ...defaultManager,
  createAuthManager,
  serializeValue,
  deserializeValue,
  encodeBoundedTable,
};
