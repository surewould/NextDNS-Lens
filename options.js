const els = {
  apiKey: document.getElementById('apiKey'),
  profileId: document.getElementById('profileId'),
  deviceName: document.getElementById('deviceName'),
  detectMsg: document.getElementById('detectMsg'),
  saveMsg: document.getElementById('saveMsg'),
};

function send(message) {
  return new Promise((resolve) => chrome.runtime.sendMessage(message, resolve));
}

function setDetectMsg(text, kind) {
  els.detectMsg.textContent = text;
  els.detectMsg.className = 'msg' + (kind ? ' ' + kind : '');
}

function setProfileOptions(profiles, selectedId) {
  els.profileId.innerHTML = '';
  const none = document.createElement('option');
  none.value = ''; none.textContent = '— select —';
  els.profileId.appendChild(none);
  for (const p of profiles) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id;
    els.profileId.appendChild(opt);
  }
  if (selectedId) els.profileId.value = selectedId;
}

async function restore() {
  const c = await chrome.storage.local.get(['apiKey', 'profileId', 'deviceName']);
  els.apiKey.value = c.apiKey || '';
  els.deviceName.value = c.deviceName || '';
  // With a stored key, fetch the profile list so the saved profile shows by
  // name (not a bare id) and the dropdown is usable without re-running Detect.
  if (c.apiKey && c.profileId) {
    const res = await send({ type: 'listProfiles', apiKey: c.apiKey });
    if (res && res.ok && res.profiles) {
      setProfileOptions(res.profiles, c.profileId);
      return;
    }
  }
  if (c.profileId) {
    const opt = document.createElement('option');
    opt.value = c.profileId; opt.textContent = c.profileId;
    els.profileId.appendChild(opt);
    els.profileId.value = c.profileId;
  }
}

document.getElementById('detect').addEventListener('click', async () => {
  setDetectMsg('Detecting…');
  const res = await send({ type: 'detectAndList', apiKey: els.apiKey.value.trim() });
  if (!res || !res.ok) { setDetectMsg('Detection failed.', 'err'); return; }

  const d = res.detect;
  // test.nextdns.io reports the profile as a FINGERPRINT (e.g. "fp…"), not
  // the short id (e.g. "a1b2c3"). Map it to a real profile via the list's
  // fingerprint field rather than treating it as an id.
  let detectedFingerprint = '';
  if (d && d.status === 'ok') {
    if (d.deviceName && !els.deviceName.value) els.deviceName.value = d.deviceName;
    detectedFingerprint = d.profile || '';
  }

  let matched = false;
  if (res.profiles) {
    let selectId = '';
    if (detectedFingerprint) {
      const m = res.profiles.find((p) => p.fingerprint && p.fingerprint === detectedFingerprint);
      if (m) { selectId = m.id; matched = true; }
    }
    setProfileOptions(res.profiles, selectId);
  } else if (res.profilesError) {
    setDetectMsg(`Profiles: ${res.profilesError}`, 'err');
    return;
  }

  const parts = [];
  if (d && d.status === 'ok') {
    parts.push(`Active via ${d.protocol || 'NextDNS'}${d.deviceName ? ' as ' + d.deviceName : ''}`);
    if (res.profiles) {
      parts.push(matched ? 'profile matched' : 'could not match active profile — pick it manually');
    }
  } else if (d) {
    parts.push(`This browser is not using NextDNS (status: ${d.status || 'unknown'})`);
  }
  if (res.detectError) parts.push(`detect: ${res.detectError}`);
  setDetectMsg(parts.join(' — ') || 'Done.', (d && d.status === 'ok' && matched) ? 'ok' : (d && d.status === 'ok' ? 'warn' : 'err'));
});

document.getElementById('save').addEventListener('click', async () => {
  await chrome.storage.local.set({
    apiKey: els.apiKey.value.trim(),
    profileId: els.profileId.value,
    deviceName: els.deviceName.value.trim(),
  });
  els.saveMsg.textContent = 'Saved';
  setTimeout(() => { els.saveMsg.textContent = ''; }, 1400);
});

document.getElementById('forget').addEventListener('click', async (e) => {
  e.preventDefault();
  await chrome.storage.local.remove('apiKey');
  els.apiKey.value = '';
  setDetectMsg('API key removed.', 'ok');
});

restore();
