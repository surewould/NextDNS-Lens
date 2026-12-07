# NextDNS Lens

This is an unofficial extension, not authored by NextDNS.

A Chrome / Brave (Manifest V3) extension that shows which domains on the current
page are being **blocked by NextDNS** and why, lets you **allowlist** them in one
click, and then flushes the **host resolver (DNS) cache + socket pools** and
reloads so the page reconnects cleanly against fresh DNS.

It grew out of a NextDNS pain point: a blocked domain resolves to a block-page /
TLS-interception server, and after you unblock it a plain reload reuses the live
connection and stays on the block page. This extension clears the host cache,
flushes the socket pools, and hard-reloads in one action.

## Install

1. Enable the flag and **restart the browser** (needed so the extension can run
   the clear on the internal `net-internals` page):
   - Chrome: `chrome://flags/#extensions-on-chrome-urls` → **Enabled**
   - Brave: `brave://flags/#extensions-on-chrome-urls` → **Enabled**
2. `chrome://extensions` (or `brave://extensions`) → **Developer mode** →
   **Load unpacked** → select this folder.
3. Right-click the icon → **Settings** → paste your NextDNS **API key**
   (my.nextdns.io → Account → API) → **Detect** (auto-fills device + profile) →
   **Save**.

Requires NextDNS **logging enabled**. If the browser reaches NextDNS at the OS or
router level instead of through its own Secure DNS, flushing the browser's caches
won't reach the OS DNS cache.

## Use

- **Left-click** the icon → a popup listing the blocked domains on the current
  tab, each with its reason(s) and an **Allow** button. Allow → the domain is
  added to your NextDNS allowlist → the caches are flushed and the tab reloads.
- A **red count** on the icon = the current tab requested that many blocked
  domains (the icon also switches to its alert variant).
- Popup footer buttons:
  - **Rescan** — re-query the logs and re-correlate the current tab.
  - **Settings** — open the settings page.
  - **Open logs** — open your NextDNS logs, pre-filtered to this device and
    "blocked queries only" (the filters are applied for you on the page).
  - **Flush & reload** — clear host cache + flush sockets + hard-reload.
- **Flush & reload** is also available via the **`Alt+Shift+F`** shortcut and the
  right-click **Flush DNS cache now** item, for when you don't need the popup.
- **Right-click** the icon → **Flush DNS cache now**, **About**, **Settings**.

## Settings

- **API key** — your NextDNS API key. Stored only on this device, sent only to
  `api.nextdns.io`. Use **Forget key** to remove it.
- **Detect** — queries `test.nextdns.io` (which resolves through your browser's
  NextDNS DoH) to auto-fill the **device name** and select the active **profile**.
- **Profile** — the NextDNS profile whose logs/allowlist are used. The dropdown
  is populated by name once a key is saved.
- **Device name** — used to scope the blocked-log lookup to this browser.

## How detection works

- `chrome.webRequest` records, per tab, the hostnames the page requested.
- The NextDNS **logs API** (`GET /profiles/{id}/logs?status=blocked`) says which
  domains were blocked and why. Calls run in the service worker, which bypasses
  the browser's CORS restriction on the API-key header. The query is scoped to
  your device (by id, learned from the logs) so a busy multi-device account
  doesn't crowd out this browser's blocks.
- The two are intersected by exact domain → the per-tab blocked list. A
  name-resolution failure (e.g. NXDOMAIN with no block page) is also flagged as a
  possible block.
- **Auto-detect** uses `test.nextdns.io` for the device name and a profile
  *fingerprint*, then maps that fingerprint to your profile id via
  `GET /profiles` (the short id, e.g. `a1b2c3`, is not what `test.nextdns.io`
  reports).

## Permissions

| Permission | Why |
| --- | --- |
| `webRequest` + `<all_urls>` | Observe which hostnames each tab requests (observational only — no request contents, and nothing leaves the device). |
| `scripting` + `chrome://net-internals/*` | Run the host-cache / socket flush on the internal `net-internals` page. |
| `contextMenus` | The right-click icon menu. |
| `storage` | Store the API key, profile, and device name locally. |

## Privacy

- Your NextDNS **API key** is stored only in `chrome.storage.local` on this
  device (never `storage.sync`) and is sent only to `api.nextdns.io`. It grants
  full control of your NextDNS account; use **Forget key** in Settings to remove
  it.
- Per-tab hostnames are kept in memory / `chrome.storage.session` for
  correlation and never transmitted anywhere.

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | MV3 manifest. |
| `background.js` | Service worker: request tracking, NextDNS API, correlation, badge/icon, flush. |
| `popup.html` / `popup.js` | Blocked-domains popup. |
| `options.html` / `options.js` | Settings (API key, detect, profile, device). |
| `about.html` / `about.js` | About dialog. |
| `logs-filter.js` | Content script on the NextDNS logs page; applies the device + "blocked only" filters when opened via **Open logs**. |
| `icons/` | Normal + red alert (blocked-state) icons. |
