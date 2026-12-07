const statusEl = document.getElementById('status');
const listEl = document.getElementById('list');
const hostEl = document.getElementById('host');

let currentTab = null;
let currentProfileId = '';
let currentDeviceName = '';

function send(message) {
  return new Promise((resolve) => chrome.runtime.sendMessage(message, resolve));
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch (e) { return ''; }
}

function flushErrorText(reason) {
  return reason === 'inject-failed'
    ? 'Flush failed — enable chrome://flags/#extensions-on-chrome-urls and restart.'
    : 'Flush failed.';
}

function setStatus(text, warn) {
  statusEl.textContent = text;
  statusEl.classList.toggle('warn', !!warn);
}

function renderEmpty(text) {
  listEl.innerHTML = '';
  const d = document.createElement('div');
  d.className = 'empty';
  d.textContent = text;
  listEl.appendChild(d);
}

function renderBlocked(blocked) {
  listEl.innerHTML = '';
  if (!blocked.length) {
    renderEmpty('No blocked domains detected on this page.');
    return;
  }
  for (const item of blocked) {
    const row = document.createElement('div');
    row.className = 'row';

    const meta = document.createElement('div');
    meta.className = 'meta';
    const dom = document.createElement('div');
    dom.className = 'domain';
    dom.textContent = item.domain;
    meta.appendChild(dom);

    const reasons = document.createElement('div');
    reasons.className = 'reasons';
    const labels = (item.reasons && item.reasons.length) ? item.reasons : ['Blocked'];
    for (const r of labels) {
      const tag = document.createElement('span');
      tag.className = 'tag' + (item.source === 'error' ? ' soft' : '');
      tag.textContent = r;
      reasons.appendChild(tag);
    }
    meta.appendChild(reasons);

    const allow = document.createElement('button');
    allow.className = 'allow';
    allow.textContent = 'Allow';
    allow.addEventListener('click', async () => {
      allow.disabled = true;
      allow.textContent = 'Allowing…';
      const res = await send({ type: 'allow', domain: item.domain, tabId: currentTab.id });
      if (res && res.ok) {
        if (res.flushed) {
          setStatus(`Allowed ${item.domain} — reloading…`);
          window.close();
        } else {
          // Allowlisting worked but the flush couldn't run (e.g. flag off).
          allow.textContent = 'Allowed';
          setStatus(`Allowed ${item.domain}. ${flushErrorText(res.flushReason)}`, true);
        }
      } else {
        allow.disabled = false;
        allow.textContent = 'Retry';
        setStatus((res && res.error) ? `Error: ${res.error}` : 'Allowlist request failed.', true);
      }
    });

    row.appendChild(meta);
    row.appendChild(allow);
    listEl.appendChild(row);
  }
}

async function load() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab;
  hostEl.textContent = tab ? hostOf(tab.url) : '';
  if (!tab) {
    setStatus('No active tab.', true);
    renderEmpty('—');
    return;
  }

  const state = await send({ type: 'getPopupState', tabId: tab.id });
  if (!state || !state.ok) {
    setStatus('Could not read extension state.', true);
    renderEmpty('—');
    return;
  }

  currentProfileId = state.profileId || '';
  currentDeviceName = state.deviceName || '';
  document.getElementById('logs').disabled = !currentProfileId;
  if (!state.hasKey || !state.configured) {
    setStatus('Add your NextDNS API key and profile in Settings to see blocked domains.', true);
    renderEmpty('Not configured.');
    return;
  }

  const bits = [];
  if (state.deviceName) bits.push(`Device: ${state.deviceName}`);
  if (state.profileId) bits.push(`Profile ${state.profileId}`);
  if (state.logError) {
    setStatus(`NextDNS logs error: ${state.logError}`, true);
  } else {
    setStatus(bits.join('  •  ') || 'Configured');
  }
  renderBlocked(state.blocked || []);
}

document.getElementById('rescan').addEventListener('click', async () => {
  if (!currentTab) return;
  setStatus('Rescanning…');
  const res = await send({ type: 'rescan', tabId: currentTab.id });
  if (res && res.ok) {
    renderBlocked(res.blocked || []);
    setStatus(res.logError ? `NextDNS logs error: ${res.logError}` : 'Rescanned.');
  }
});

document.getElementById('flush').addEventListener('click', async () => {
  if (!currentTab) return;
  setStatus('Flushing & reloading…');
  const r = await send({ type: 'flushReload', tabId: currentTab.id });
  if (r && r.ok) { window.close(); return; }
  setStatus(flushErrorText(r && r.reason), true);
});

document.getElementById('logs').addEventListener('click', () => {
  if (!currentProfileId) return;
  // Pre-set filters (device + blocked only) are passed in the hash for the
  // content script to apply once the SPA has rendered.
  const hash = currentDeviceName
    ? `#lens=${encodeURIComponent(JSON.stringify({ device: currentDeviceName, blockedOnly: true }))}`
    : '#lens=' + encodeURIComponent(JSON.stringify({ blockedOnly: true }));
  chrome.tabs.create({ url: `https://my.nextdns.io/${currentProfileId}/logs${hash}` });
});

document.getElementById('settings').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

load();
