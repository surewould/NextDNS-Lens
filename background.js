// NextDNS Lens - MV3 service worker
//
// Responsibilities:
//  1. Flush the host resolver (DNS) cache + socket pools via net-internals,
//     then reload (left over from the original flusher; now on a command /
//     context menu / popup button instead of a left-click).
//  2. Track, per tab, the hostnames the page requested (chrome.webRequest).
//  3. Talk to the NextDNS API (from the service worker, which bypasses CORS):
//     detect the active profile/device, read blocked logs, add allowlist entries.
//  4. Correlate (tab hostnames) x (blocked logs) -> the blocked domains on the
//     current page, with reasons, and surface them via a toolbar badge/icon and
//     the popup.
//
// Requires chrome://flags/#extensions-on-chrome-urls enabled (for the flush).

const API_BASE = 'https://api.nextdns.io';
const TEST_URL = 'https://test.nextdns.io';
const LOGS_WINDOW = '-10m';
const LOGS_TTL_MS = 5000;
const SCAN_DELAY_MS = 2500;
const ERROR_BADGE_MS = 3500;
const DEFAULT_TITLE = 'NextDNS Lens';

// ===========================================================================
// Config
// ===========================================================================
async function getConfig() {
  const c = await chrome.storage.local.get(['apiKey', 'profileId', 'deviceName']);
  return {
    apiKey: c.apiKey || '',
    profileId: c.profileId || '',
    deviceName: c.deviceName || '',
  };
}

// ===========================================================================
// Per-tab request tracking
//   mem: tabId -> { hosts:Set<string>, errors:Map<host,reason>, url:string }
//   Mirrored into chrome.storage.session so a recycled service worker can
//   rebuild state for a tab the user is still viewing.
// ===========================================================================
const mem = new Map();
const persistTimers = new Map();
const lastActivationScan = new Map(); // throttles tab-switch rescans

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch (e) { return null; }
}

function freshTab(url) {
  return { hosts: new Set(), errors: new Map(), url: url || '' };
}

function serialize(td) {
  return { hosts: [...td.hosts], errors: [...td.errors.entries()], url: td.url };
}
function deserialize(o) {
  const td = freshTab(o && o.url);
  if (o && Array.isArray(o.hosts)) o.hosts.forEach((h) => td.hosts.add(h));
  if (o && Array.isArray(o.errors)) o.errors.forEach(([h, r]) => td.errors.set(h, r));
  return td;
}

function schedulePersist(tabId) {
  if (persistTimers.has(tabId)) clearTimeout(persistTimers.get(tabId));
  persistTimers.set(tabId, setTimeout(() => {
    persistTimers.delete(tabId);
    const td = mem.get(tabId);
    if (td) chrome.storage.session.set({ [`tab:${tabId}`]: serialize(td) }).catch(() => {});
  }, 600));
}

async function loadTab(tabId) {
  if (mem.has(tabId)) return mem.get(tabId);
  try {
    const key = `tab:${tabId}`;
    const got = await chrome.storage.session.get(key);
    if (got && got[key]) {
      const td = deserialize(got[key]);
      mem.set(tabId, td);
      return td;
    }
  } catch (e) { /* ignore */ }
  return null;
}

function clearTab(tabId) {
  mem.delete(tabId);
  lastActivationScan.delete(tabId);
  chrome.storage.session.remove(`tab:${tabId}`).catch(() => {});
}

chrome.webRequest.onBeforeRequest.addListener((details) => {
  if (details.tabId < 0) return;
  const host = hostOf(details.url);
  if (!host) return;
  if (details.type === 'main_frame') {
    // New top-level navigation: reset this tab's set.
    mem.set(details.tabId, freshTab(details.url));
  } else if (!mem.has(details.tabId)) {
    // No in-memory entry and not a top-level load: the service worker likely
    // just restarted. Creating a partial set here and persisting it would
    // overwrite the full set still saved in storage.session. A main_frame
    // navigation (or loadTab, on demand) repopulates it instead.
    return;
  }
  const td = mem.get(details.tabId);
  td.hosts.add(host);
  schedulePersist(details.tabId);
}, { urls: ['<all_urls>'] });

chrome.webRequest.onErrorOccurred.addListener((details) => {
  if (details.tabId < 0) return;
  if (!mem.has(details.tabId)) return; // see onBeforeRequest: don't clobber persisted state
  const host = hostOf(details.url);
  if (!host) return;
  // Name-resolution failures are a secondary "possibly blocked" signal, useful
  // when NextDNS returns NXDOMAIN (no block page) or logs lag.
  if (details.error && /NAME_NOT_RESOLVED|DNS|ADDRESS_UNREACHABLE/i.test(details.error)) {
    mem.get(details.tabId).errors.set(host, details.error);
    schedulePersist(details.tabId);
  }
}, { urls: ['<all_urls>'] });

chrome.tabs.onRemoved.addListener((tabId) => clearTab(tabId));

// ===========================================================================
// NextDNS API (all calls run here in the worker -> no CORS restriction)
// ===========================================================================
async function apiGet(path, apiKey) {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { 'X-Api-Key': apiKey },
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`NextDNS API ${res.status} on ${path}`);
  return res.json();
}

async function listProfiles(apiKey) {
  const json = await apiGet('/profiles', apiKey);
  const arr = Array.isArray(json) ? json : (json.data || []);
  // The list endpoint carries each profile's fingerprint, which is what
  // test.nextdns.io reports (as its "profile" field) instead of the short id.
  return arr.map((p) => ({ id: p.id, name: (p.name || p.id), fingerprint: p.fingerprint || '' }));
}

async function detect() {
  // Resolves through the browser's configured resolver (Brave Secure DNS ->
  // NextDNS DoH), so it reports the actually-active profile and device.
  // test.nextdns.io content-negotiates: without this header it serves an HTML
  // page (JSON wrapped in <pre>), so ask for JSON explicitly.
  const res = await fetch(TEST_URL, {
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  });
  const text = await res.text();
  let j;
  try {
    j = JSON.parse(text);
  } catch (e) {
    const m = text.match(/\{[\s\S]*\}/); // fallback: pull JSON out of an HTML wrapper
    if (m) { try { j = JSON.parse(m[0]); } catch (e2) { /* ignore */ } }
  }
  if (!j) throw new Error('test.nextdns.io did not return JSON');
  return {
    status: j.status || null,
    protocol: j.protocol || null,
    deviceName: typeof j.deviceName === 'string' ? j.deviceName : null,
    // Field name for the profile id has varied; read defensively.
    profile: j.profile || j.profileId || j.profileID || null,
  };
}

let logsCache = { key: '', ts: 0, data: [] };
// Device id learned from the logs, so blocked-log queries can be scoped to this
// device server-side. Without it the recent-window query (1000 rows / 10 min)
// can be dominated by other devices on a busy account, crowding out this
// device's blocks. Empty until learned.
let learnedDevice = { name: '', id: '', confirmed: false };

async function fetchBlockedLogs(cfg, deviceId) {
  let path = `/profiles/${encodeURIComponent(cfg.profileId)}/logs`
    + `?status=blocked&from=${encodeURIComponent(LOGS_WINDOW)}&limit=1000`;
  if (deviceId) path += `&device=${encodeURIComponent(deviceId)}`;
  const json = await apiGet(path, cfg.apiKey);
  return (json && json.data) || [];
}

async function getBlockedLogs(cfg) {
  const scopeId = (cfg.deviceName && learnedDevice.name === cfg.deviceName) ? learnedDevice.id : '';
  const cacheKey = `${cfg.profileId}|${scopeId || cfg.deviceName || ''}`;
  const now = Date.now();
  if (logsCache.key === cacheKey && (now - logsCache.ts) < LOGS_TTL_MS) {
    return logsCache.data;
  }

  let data;
  if (scopeId) {
    // Scoped query. Until we've seen the device param actually return rows
    // (confirmed), a non-empty unscoped fallback guards against the API
    // handling the param differently than expected — it can never regress
    // results to empty, and scanTab still filters by device name. Once
    // confirmed, an empty scoped result is trusted (the device genuinely has
    // no recent blocks), so a quiet device no longer double-fetches.
    try {
      data = await fetchBlockedLogs(cfg, scopeId);
      if (data.length > 0) learnedDevice.confirmed = true;
      else if (!learnedDevice.confirmed) data = await fetchBlockedLogs(cfg, '');
    } catch (e) {
      data = await fetchBlockedLogs(cfg, '');
    }
  } else {
    data = await fetchBlockedLogs(cfg, '');
    // Learn this device's id from the logs so later queries can scope.
    if (cfg.deviceName) {
      const hit = data.find((e) => e.device && e.device.name === cfg.deviceName && e.device.id);
      if (hit) learnedDevice = { name: cfg.deviceName, id: String(hit.device.id), confirmed: false };
    }
  }

  logsCache = { key: cacheKey, ts: now, data };
  return data;
}

async function allowDomain(cfg, domain) {
  const res = await fetch(`${API_BASE}/profiles/${encodeURIComponent(cfg.profileId)}/allowlist`, {
    method: 'POST',
    headers: { 'X-Api-Key': cfg.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: domain, active: true }),
  });
  if (!res.ok && res.status !== 409) {
    // 409 = already present; treat as success.
    throw new Error(`Allowlist add failed (${res.status})`);
  }
  logsCache.ts = 0; // force a fresh scan next time
  return true;
}

// ===========================================================================
// Correlation + badge
// ===========================================================================
async function scanTab(tabId) {
  const cfg = await getConfig();
  if (!cfg.apiKey || !cfg.profileId) {
    setBadge(tabId, 0);
    return { configured: false, blocked: [], cfg };
  }

  const td = await loadTab(tabId);
  const hosts = td ? td.hosts : new Set();
  const errors = td ? td.errors : new Map();

  let logs = [];
  let logError = null;
  try {
    logs = await getBlockedLogs(cfg);
  } catch (e) {
    logError = String((e && e.message) || e);
  }

  // Most-recent reasons per blocked domain, scoped to this device when known.
  const reasonsByDomain = new Map();
  for (const entry of logs) {
    if (cfg.deviceName) {
      const dn = entry.device && entry.device.name;
      if (dn !== cfg.deviceName) continue;
    }
    const d = (entry.domain || '').toLowerCase();
    if (!d || reasonsByDomain.has(d)) continue;
    reasonsByDomain.set(d, (entry.reasons || []).map((r) => r.name || r.id).filter(Boolean));
  }

  // Match requested hosts to blocked log entries by exact domain. NextDNS logs
  // the exact queried FQDN that was blocked, so a host the page queried and that
  // was blocked appears here verbatim. (Suffix/parent matching was tried and
  // reverted: it mislabels a successfully-loaded subdomain of a blocked parent
  // as blocked — e.g. right after you allowlist one, the parent's other blocks
  // linger in the log window and keep flagging the now-allowed host.)
  const blocked = [];
  const seen = new Set();
  for (const h of hosts) {
    if (reasonsByDomain.has(h) && !seen.has(h)) {
      seen.add(h);
      blocked.push({ domain: h, reasons: reasonsByDomain.get(h), source: 'log' });
    }
  }
  // Unresolved hosts not already confirmed via logs.
  for (const [h] of errors) {
    if (!seen.has(h)) {
      seen.add(h);
      blocked.push({ domain: h, reasons: ['Unresolved (possible block)'], source: 'error' });
    }
  }

  setBadge(tabId, blocked.length);
  return { configured: true, blocked, cfg, logError };
}

function setBadge(tabId, count) {
  const text = count > 0 ? String(count) : '';
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  if (count > 0) chrome.action.setBadgeBackgroundColor({ tabId, color: '#e03131' }).catch(() => {});
  setTabIcon(tabId, count > 0);
}

function setTabIcon(tabId, alert) {
  const base = alert ? 'icons/alert' : 'icons/icon';
  chrome.action.setIcon({
    tabId,
    path: { 16: `${base}16.png`, 32: `${base}32.png`, 48: `${base}48.png`, 128: `${base}128.png` },
  }).catch(() => {});
}

// Re-scan when a page finishes loading (after a short delay so logs populate)
// and when the user switches tabs. Tab switches are throttled so rapidly
// cycling tabs doesn't re-run correlation (and re-badge) the same tab on every
// activation; the popup's own getPopupState/rescan always run unthrottled.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'complete') setTimeout(() => scanTab(tabId).catch(() => {}), SCAN_DELAY_MS);
});
chrome.tabs.onActivated.addListener((info) => {
  const now = Date.now();
  if (now - (lastActivationScan.get(info.tabId) || 0) < 3000) return;
  lastActivationScan.set(info.tabId, now);
  scanTab(info.tabId).catch(() => {});
});

// ===========================================================================
// Flush host cache + sockets (net-internals), then reload a tab
// ===========================================================================
function waitForComplete(tabId, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    function listener(id, i) { if (id === tabId && i.status === 'complete') finish(); }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

function injectedClear() {
  const send = (msg) => {
    try {
      if (typeof chrome !== 'undefined' && typeof chrome.send === 'function') {
        chrome.send(msg);
        return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  };
  const hostCleared = send('clearHostResolverCache');
  send('closeIdleSockets');
  send('flushSocketPools');
  if (hostCleared) return { ok: true };
  const btn = document.getElementById('dns-view-clear-cache');
  if (btn) { btn.click(); return { ok: true }; }
  return { ok: false };
}

async function flushHostCacheAndSockets() {
  const tab = await chrome.tabs.create({ url: 'chrome://net-internals/#dns', active: false });
  const tabId = tab.id;
  try {
    await waitForComplete(tabId);
    const results = await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN', func: injectedClear,
    });
    const outcome = results && results[0] && results[0].result;
    return outcome && outcome.ok ? { ok: true } : { ok: false, reason: 'unavailable' };
  } catch (e) {
    return { ok: false, reason: 'inject-failed', error: String((e && e.message) || e) };
  } finally {
    try { await chrome.tabs.remove(tabId); } catch (e) { /* already gone */ }
  }
}

async function reloadTab(tabId) {
  if (tabId == null || tabId === chrome.tabs.TAB_ID_NONE) return;
  await new Promise((r) => setTimeout(r, 250));
  try { await chrome.tabs.reload(tabId, { bypassCache: true }); } catch (e) { /* ignore */ }
}

// Only used for flushes started without the popup open (keyboard command /
// right-click menu), where there is nowhere else to report a failure. Shown on
// the specific tab so it never disturbs other tabs' blocked-count badges, and
// restored to that tab's real count when it clears.
let errorBadgeTimer = null;
function flashFlushError(tabId, reason) {
  const title = reason === 'inject-failed'
    ? 'Flush failed — enable chrome://flags/#extensions-on-chrome-urls (brave://flags/...) and restart.'
    : 'Could not clear the host resolver cache.';
  if (tabId != null && tabId !== chrome.tabs.TAB_ID_NONE) {
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#e03131' }).catch(() => {});
    chrome.action.setBadgeText({ tabId, text: '!' }).catch(() => {});
  }
  chrome.action.setTitle({ title }).catch(() => {});
  if (errorBadgeTimer) clearTimeout(errorBadgeTimer);
  errorBadgeTimer = setTimeout(() => {
    chrome.action.setTitle({ title: DEFAULT_TITLE }).catch(() => {});
    if (tabId != null) scanTab(tabId).catch(() => {}); // restore the real count
    errorBadgeTimer = null;
  }, ERROR_BADGE_MS);
}

// Flush host cache + sockets, then reload the tab. Reload is unconditional:
// every entry point (popup button, command, menu) means "flush and reload".
async function flushAndReload(tabId) {
  const result = await flushHostCacheAndSockets();
  if (result.ok) {
    await reloadTab(tabId);
    return { ok: true };
  }
  flashFlushError(tabId, result.reason);
  return { ok: false, reason: result.reason };
}

async function activeTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab ? tab.id : null;
}

// ===========================================================================
// Messaging (popup + options)
// ===========================================================================
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      switch (msg && msg.type) {
        case 'getPopupState': {
          const state = await scanTab(msg.tabId);
          sendResponse({
            ok: true,
            configured: state.configured,
            blocked: state.blocked,
            deviceName: state.cfg.deviceName,
            profileId: state.cfg.profileId,
            hasKey: !!state.cfg.apiKey,
            logError: state.logError || null,
          });
          break;
        }
        case 'rescan': {
          logsCache.ts = 0;
          const state = await scanTab(msg.tabId);
          sendResponse({ ok: true, blocked: state.blocked, logError: state.logError || null });
          break;
        }
        case 'allow': {
          const cfg = await getConfig();
          await allowDomain(cfg, msg.domain);
          const r = await flushAndReload(msg.tabId);
          sendResponse({ ok: true, flushed: r.ok, flushReason: r.reason || null });
          break;
        }
        case 'flushReload': {
          const r = await flushAndReload(msg.tabId);
          sendResponse(r);
          break;
        }
        case 'listProfiles': {
          try {
            const profiles = await listProfiles(msg.apiKey);
            sendResponse({ ok: true, profiles });
          } catch (e) {
            sendResponse({ ok: false, error: String((e && e.message) || e) });
          }
          break;
        }
        case 'detectAndList': {
          const out = { ok: true };
          try { out.detect = await detect(); } catch (e) { out.detectError = String(e.message || e); }
          if (msg.apiKey) {
            try { out.profiles = await listProfiles(msg.apiKey); }
            catch (e) { out.profilesError = String(e.message || e); }
          }
          sendResponse(out);
          break;
        }
        default:
          sendResponse({ ok: false, error: 'unknown message' });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
  })();
  return true; // async response
});

// ===========================================================================
// Command + context menu for the manual flush
// ===========================================================================
chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'flush-now') await flushAndReload(await activeTabId());
});

function createMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'flush-now', title: 'Flush DNS cache now', contexts: ['action'] });
    chrome.contextMenus.create({ id: 'sep', type: 'separator', contexts: ['action'] });
    chrome.contextMenus.create({ id: 'about', title: 'About', contexts: ['action'] });
    chrome.contextMenus.create({ id: 'settings', title: 'Settings', contexts: ['action'] });
  });
}
chrome.runtime.onInstalled.addListener(createMenus);
chrome.runtime.onStartup.addListener(createMenus);

chrome.contextMenus.onClicked.addListener(async (info) => {
  if (info.menuItemId === 'flush-now') {
    await flushAndReload(await activeTabId());
  } else if (info.menuItemId === 'settings') {
    chrome.windows.create({ url: chrome.runtime.getURL('options.html'), type: 'popup', width: 460, height: 520 });
  } else if (info.menuItemId === 'about') {
    chrome.windows.create({ url: chrome.runtime.getURL('about.html'), type: 'popup', width: 440, height: 400 });
  }
});
